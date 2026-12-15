/**
 * Operations actions of the global assistant (SERVER ONLY; draft 0049): inventory, workforce and payables.
 *
 * Levels (approved architecture):
 *   2 draft  — purchase-order draft, vendor-bill draft: created as DRAFTS the user then reviews on screen;
 *              never submitted, approved, received or paid by the assistant.
 *   3 write  — stock adjustment (pending approval unless the user is an approver, exactly as on screen), reorder
 *              settings, one shift, employee contact / position, a vendor: BEFORE / AFTER, re-checked at execution.
 *   5        — paying, approving, receiving goods, pay rates, employee status, payroll: NOT here (screen only).
 * Every action calls the same database function / RLS path the screen uses, with the user's own session.
 */
import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import { def, uuid, DAY, limit, cap, money, qty, fail, term, out, propose, kindEnabled, type ToolContext } from '@/lib/assistant/kit'
import { defineAction, type ActionContext, type ActionResult } from '@/lib/assistant/actions'
import { workforceRules, zonedToIso } from '@/lib/workforce/context'

const QTY = /^\d{1,10}(\.\d{1,3})?$/
const PRICE = /^\d{1,11}(\.\d{1,2})?$/
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const clean = (s: string | null | undefined) => (s ?? '').replace(/[<>]/g, '').trim()
export const toCents = (s: string) => { const [w, f = ''] = s.split('.'); return Number(w) * 100 + Number((f + '00').slice(0, 2)) }
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v))
const qtyOrNull = (v: unknown) => (v === null || v === undefined ? null : qty(v as number))
const dbError = (m: string) => (/FORBIDDEN|BRANCH_FORBIDDEN|permission denied|row-level security/i.test(m) ? 'forbidden' : /CONFLICT/.test(m) ? 'changed_meanwhile' : 'save_failed')

async function resolveBranch(ctx: ToolContext, branchId: string | undefined): Promise<{ id: string; name: string }> {
  let q = ctx.supabase.from('branches').select('id, name').eq('company_id', ctx.companyId).is('archived_at', null)
  if (branchId) q = q.eq('id', branchId)
  const { data, error } = await q.limit(3)
  if (error) fail('data_unavailable')
  const rows = (data ?? []) as { id: string; name: string }[]
  if (branchId && !rows.length) fail('not_found')
  if (rows.length !== 1) fail('branch_required')
  return rows[0]
}
type Item = { id: string; code: string; name: string; unit: string; track_inventory: boolean; status: string; cost_cents: number | null }
async function items(ctx: ToolContext, ids: string[]): Promise<Map<string, Item>> {
  const { data, error } = await ctx.supabase.from('catalog_items').select('id, code, name, unit, track_inventory, status, cost_cents').eq('company_id', ctx.companyId).in('id', [...new Set(ids)])
  if (error) fail('data_unavailable')
  return new Map(((data ?? []) as Item[]).map((i) => [i.id, i]))
}
async function vendorOf(ctx: ToolContext | ActionContext, id: string) {
  const { data } = await ctx.supabase.from('vendors').select('id, name, tax_id, email, phone, address, status').eq('company_id', ctx.companyId).eq('id', id).maybeSingle()
  return data as { id: string; name: string; tax_id: string | null; email: string | null; phone: string | null; address: string | null; status: string } | null
}
async function stockOf(supabase: SupabaseClient, companyId: string, branch: string, item: string, variant: string | null) {
  const { data } = await supabase.from('inventory_stock').select('on_hand').eq('company_id', companyId).eq('branch_id', branch).eq('item_id', item)
    .eq('variant_key', variant ?? '00000000-0000-0000-0000-000000000000').maybeSingle()
  return Number((data as { on_hand: number | string } | null)?.on_hand ?? 0)
}

// ============================================================ payables: read vendors and categories (the ids the actions need)
export const vendorsTool = def({
  name: 'search_vendors',
  description: 'Search the company vendors (suppliers) by name or tax id, and list the active expense categories. Returns ids to use in propose_vendor_update, propose_bill_draft and propose_purchase_order_draft. Read only.',
  schema: z.object({ query: z.string().max(80).optional(), limit }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['payables.view'] || a.perms['payables.create'],
  async run(ctx, input) {
    let q = ctx.supabase.from('vendors').select('id, name, tax_id, email, phone, status', { count: 'exact' }).eq('company_id', ctx.companyId).eq('status', 'active')
    const t = term(input.query)
    if (t) q = q.or(`name.ilike.%${t}%,tax_id.ilike.%${t}%`)
    const [{ data, error, count }, cats] = await Promise.all([q.order('name').limit(cap(input.limit)),
      ctx.supabase.from('expense_categories').select('id, name, name_en').eq('company_id', ctx.companyId).eq('status', 'active').order('name').limit(60)])
    if (error) fail(/permission denied|FORBIDDEN/i.test(error.message) ? 'forbidden' : 'data_unavailable')
    const rows = (data ?? []) as { id: string; name: string; tax_id: string | null; email: string | null; phone: string | null }[]
    const categories = ((cats.data ?? []) as { id: string; name: string; name_en: string | null }[]).map((c) => ({ id: c.id, name: ctx.locale === 'en' ? c.name_en ?? c.name : c.name }))
    return out({ total_matching: count ?? rows.length, shown: rows.length, vendors: rows.map((v) => ({ id: v.id, name: v.name, tax_id: v.tax_id, email: v.email, phone: v.phone, link: `/payables/vendors/${v.id}` })), categories },
      { total_matching: 'count', shown: 'count', id: 'text', name: 'text', tax_id: 'text', email: 'text', phone: 'text' },
      { source: 'vendors, expense_categories', complete: (count ?? rows.length) <= rows.length })
  },
})

// ============================================================ inventory: purchase-order DRAFT (level 2)
const PoLine = z.object({ item_id: uuid, variant_id: uuid.optional(), qty: z.string().regex(QTY), unit_cost: z.string().regex(PRICE) }).strict()
export const proposePoDraft = def({
  name: 'propose_purchase_order_draft',
  description: 'PROPOSE a purchase order DRAFT to a vendor (items from search_catalog that track stock, quantities and unit costs as decimal strings). The user reviews and confirms; it is created as a DRAFT only — submitting, approving and receiving stay on the purchase-order screen.',
  schema: z.object({ vendor_id: uuid, branch_id: uuid.optional(), expected_date: z.string().regex(DAY).optional(), notes: z.string().max(500).optional(), lines: z.array(PoLine).min(1).max(30) }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['inventory.operate'] && kindEnabled(a, 'inventory_po_draft'),
  async run(ctx, input) {
    const vendor = await vendorOf(ctx, input.vendor_id)
    if (!vendor || vendor.status !== 'active') fail('not_found')
    const branch = await resolveBranch(ctx, input.branch_id)
    const found = await items(ctx, input.lines.map((l) => l.item_id))
    let total = 0
    const lines = input.lines.map((l) => {
      const it = found.get(l.item_id)
      if (!it || !it.track_inventory || it.status !== 'active') fail('item_not_stocked')
      const cost = toCents(l.unit_cost)
      total += Math.round(Number(l.qty) * cost)
      return { item: l.item_id, variant: l.variant_id ?? null, qty: l.qty, unit_cost: String(cost), label: `${qty(l.qty)} × ${it.code} ${it.name} @ ${money(cost)}` }
    })
    const review = { vendor: vendor.name, branch: branch.name, expected_date: input.expected_date ?? null, lines: lines.map((l) => l.label).join(' · '), total: money(total) }
    const summary = `${ctx.locale === 'en' ? 'Purchase order draft' : 'Borrador de orden de compra'} · ${vendor.name} · ${money(total)}`
    const id = await propose(ctx, 'inventory_po_draft', summary, { review, po: { vendor: vendor.id, branch: branch.id, expected: input.expected_date ?? null, notes: clean(input.notes) || null,
      lines: lines.map((l) => { const { label, ...rest } = l; void label; return rest }) } })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'draft', ...review }, { action_id: 'text', vendor: 'text', branch: 'text', total: 'money' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'Shown to the user; created as a DRAFT only after Confirm.' })
  },
})
const PoPayload = z.object({
  review: z.record(z.string(), z.unknown()),
  po: z.object({ vendor: z.uuid(), branch: z.uuid(), expected: z.string().regex(DAY).nullable(), notes: z.string().max(500).nullable(),
    lines: z.array(z.object({ item: z.uuid(), variant: z.uuid().nullable(), qty: z.string().regex(QTY), unit_cost: z.string().regex(/^\d{1,11}$/) }).strict()).min(1).max(30) }).strict(),
}).strict()

// ============================================================ inventory: stock adjustment (level 3)
const ADJ_KINDS = ['adjustment_in', 'adjustment_out', 'damaged', 'lost', 'unsellable'] as const
const OUT_KINDS = new Set(['adjustment_out', 'damaged', 'lost', 'unsellable'])
export const proposeAdjustment = def({
  name: 'propose_stock_adjustment',
  description: 'PROPOSE a stock adjustment of one product in one branch: kind adjustment_in, adjustment_out, damaged, lost or unsellable; quantity as a decimal string; a reason (3–300 characters). The user sees stock BEFORE / AFTER and confirms; if the user does not approve inventory, it stays PENDING approval (as on the adjustments screen). Not for sales, receipts or transfers.',
  schema: z.object({ item_id: uuid, variant_id: uuid.optional(), branch_id: uuid.optional(), kind: z.enum(ADJ_KINDS), qty: z.string().regex(QTY), reason: z.string().min(3).max(300) }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['inventory.operate'] && kindEnabled(a, 'inventory_adjustment'),
  async run(ctx, input) {
    if (Number(input.qty) <= 0) fail('invalid_quantity')
    const branch = await resolveBranch(ctx, input.branch_id)
    const it = (await items(ctx, [input.item_id])).get(input.item_id)
    if (!it || !it.track_inventory) fail('item_not_stocked')
    const now = await stockOf(ctx.supabase, ctx.companyId, branch.id, it.id, input.variant_id ?? null)
    const next = OUT_KINDS.has(input.kind) ? now - Number(input.qty) : now + Number(input.qty)
    const reason = clean(input.reason)
    if (reason.length < 3) fail('reason_required')
    const before = { on_hand: qty(now) }
    const after = { on_hand: qty(next), adjustment: `${input.kind} ${OUT_KINDS.has(input.kind) ? '−' : '+'}${qty(input.qty)}`, reason }
    const summary = `${ctx.locale === 'en' ? 'Stock adjustment' : 'Ajuste de existencias'} · ${it.code} · ${branch.name}`
    const id = await propose(ctx, 'inventory_adjustment', summary, { target: { item: it.id, code: it.code, variant: input.variant_id ?? null, branch: branch.id, kind: input.kind, qty: input.qty }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', code: it.code, branch: branch.name, before, after }, { action_id: 'text', code: 'text', branch: 'text', on_hand: 'quantity' },
      { source: 'assistant_propose', complete: true, note: 'Not changed yet. Without inventory approval it stays pending approval after Confirm.' })
  },
})
const AdjPayload = z.object({
  target: z.object({ item: z.uuid(), code: z.string().max(40), variant: z.uuid().nullable(), branch: z.uuid(), kind: z.enum(ADJ_KINDS), qty: z.string().regex(QTY) }).strict(),
  before: z.object({ on_hand: z.string().max(20) }).strict(),
  after: z.object({ on_hand: z.string().max(20), adjustment: z.string().max(60), reason: z.string().min(3).max(300) }).strict(),
}).strict()

// ============================================================ inventory: reorder settings (level 3)
const SETTING_KEYS = ['min_qty', 'max_qty', 'reorder_point', 'reorder_qty'] as const
const NullableQty = z.string().regex(QTY).nullable().optional()
export const proposeReorder = def({
  name: 'propose_reorder_settings',
  description: 'PROPOSE the replenishment settings of a product in a branch: min_qty, max_qty, reorder_point, reorder_qty (decimal strings; null clears one). Only the values to change. The user sees BEFORE / AFTER and confirms. Needs inventory approval.',
  schema: z.object({ item_id: uuid, variant_id: uuid.optional(), branch_id: uuid.optional(), min_qty: NullableQty, max_qty: NullableQty, reorder_point: NullableQty, reorder_qty: NullableQty }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['inventory.approve'] && kindEnabled(a, 'inventory_reorder_update'),
  async run(ctx, input) {
    const branch = await resolveBranch(ctx, input.branch_id)
    const it = (await items(ctx, [input.item_id])).get(input.item_id)
    if (!it || !it.track_inventory) fail('item_not_stocked')
    const cur = await settingsOf(ctx.supabase, ctx.companyId, branch.id, it.id, input.variant_id ?? null)
    const before: Record<string, string | null> = {}, after: Record<string, string | null> = {}
    for (const k of SETTING_KEYS) {
      const v = input[k]
      if (v === undefined) continue
      const nv = v === null ? null : qty(v)
      if (nv !== qtyOrNull(cur[k])) { before[k] = qtyOrNull(cur[k]); after[k] = nv }
    }
    if (!Object.keys(after).length) fail('nothing_to_change')
    const merged = { ...Object.fromEntries(SETTING_KEYS.map((k) => [k, qtyOrNull(cur[k])])), ...after }
    if (merged.max_qty !== null && Number(merged.max_qty) <= 0) fail('invalid_quantity')
    if (merged.max_qty !== null && merged.reorder_point !== null && Number(merged.max_qty) < Number(merged.reorder_point)) fail('max_below_reorder_point')
    const summary = `${ctx.locale === 'en' ? 'Replenishment settings' : 'Reposición'} · ${it.code} · ${branch.name}`
    const id = await propose(ctx, 'inventory_reorder_update', summary, { target: { item: it.id, code: it.code, variant: input.variant_id ?? null, branch: branch.id }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', code: it.code, before, after }, { action_id: 'text', code: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Not changed yet.' })
  },
})
type Settings = Record<(typeof SETTING_KEYS)[number], number | string | null> & { preferred_vendor_id: string | null; lead_time_days: number | null }
async function settingsOf(supabase: SupabaseClient, companyId: string, branch: string, item: string, variant: string | null): Promise<Settings> {
  const { data } = await supabase.from('inventory_item_settings').select('min_qty, max_qty, reorder_point, reorder_qty, preferred_vendor_id, lead_time_days')
    .eq('company_id', companyId).eq('branch_id', branch).eq('item_id', item).eq('variant_key', variant ?? '00000000-0000-0000-0000-000000000000').maybeSingle()
  return (data as Settings | null) ?? { min_qty: null, max_qty: null, reorder_point: null, reorder_qty: null, preferred_vendor_id: null, lead_time_days: null }
}
const SettingVals = z.object({ min_qty: z.string().max(20).nullable(), max_qty: z.string().max(20).nullable(), reorder_point: z.string().max(20).nullable(), reorder_qty: z.string().max(20).nullable() }).partial().strict()
const ReorderPayload = z.object({ target: z.object({ item: z.uuid(), code: z.string().max(40), variant: z.uuid().nullable(), branch: z.uuid() }).strict(), before: SettingVals, after: SettingVals }).strict()

// ============================================================ workforce: one shift (level 3)
export const proposeShift = def({
  name: 'propose_shift',
  description: 'PROPOSE one scheduled shift for an employee (list_employees gives ids): day YYYY-MM-DD, start and end HH:MM in the company time zone (an end before the start ends the next day), optional break minutes and notes. Refused if it overlaps another shift of that employee. The user confirms on screen. It never records punches or pay.',
  schema: z.object({ employee_id: uuid, day: z.string().regex(DAY), start: z.string().regex(TIME), end: z.string().regex(TIME), break_minutes: z.number().int().min(0).max(480).optional(), notes: z.string().max(300).optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.workforce.manages && a.perms['workforce.manage'] && kindEnabled(a, 'workforce_shift_create'),
  async run(ctx, input) {
    const { data: e } = await ctx.supabase.from('employees').select('id, first_name, last_name, status').eq('company_id', ctx.companyId).eq('id', input.employee_id).maybeSingle()
    const emp = e as { id: string; first_name: string; last_name: string; status: string } | null
    if (!emp) fail('not_found')
    if (emp.status !== 'active') fail('employee_not_active')
    const rules = await workforceRules(ctx.supabase, ctx.companyId)
    const start = zonedToIso(input.day, input.start, rules.timezone)
    let end = zonedToIso(input.day, input.end, rules.timezone)
    if (!start || !end) fail('invalid_time')
    if (end <= start) end = new Date(Date.parse(end) + 86_400_000).toISOString()
    const { count } = await ctx.supabase.from('work_shifts').select('id', { count: 'exact', head: true }).eq('employee_id', emp.id).lt('starts_at', end).gt('ends_at', start)
    if ((count ?? 0) > 0) fail('shift_overlaps')
    const name = `${emp.first_name} ${emp.last_name}`
    const after = { employee: name, day: input.day, start: input.start, end: input.end, break_minutes: String(input.break_minutes ?? 0), notes: clean(input.notes) || null }
    const summary = `${ctx.locale === 'en' ? 'Shift' : 'Turno'} · ${name} · ${input.day} ${input.start}–${input.end}`
    const id = await propose(ctx, 'workforce_shift_create', summary, { target: { employee: emp.id, starts_at: start, ends_at: end, break_minutes: input.break_minutes ?? 0 }, before: {}, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', ...after }, { action_id: 'text', employee: 'text', day: 'date' },
      { source: 'assistant_propose', complete: true, note: 'Not scheduled yet.' })
  },
})
const ShiftPayload = z.object({
  target: z.object({ employee: z.uuid(), starts_at: z.iso.datetime(), ends_at: z.iso.datetime(), break_minutes: z.number().int().min(0).max(480) }).strict(),
  before: z.object({}).strict(),
  after: z.object({ employee: z.string().max(170), day: z.string().regex(DAY), start: z.string().regex(TIME), end: z.string().regex(TIME), break_minutes: z.string().max(3), notes: z.string().max(300).nullable() }).strict(),
}).strict()

// ============================================================ workforce: employee contact / position (level 3)
const EMP_KEYS = ['email', 'phone', 'position', 'department'] as const
export const proposeEmployeeUpdate = def({
  name: 'propose_employee_update',
  description: 'PROPOSE a change to an employee\'s email, phone, position or department (department by name). Only what the user asked. Pay, rates, status and dates are NOT changeable here (screen only). The user sees BEFORE / AFTER and confirms.',
  schema: z.object({ employee_id: uuid, email: z.email().max(200).nullable().optional(), phone: z.string().max(40).nullable().optional(), position: z.string().max(80).nullable().optional(), department: z.string().max(80).nullable().optional() }).strict(),
  minTier: 'P1',
  allowed: (a) => a.workforce.manages && a.perms['workforce.manage'] && kindEnabled(a, 'workforce_employee_update'),
  async run(ctx, input) {
    const cur = await employeeOf(ctx.supabase, ctx.companyId, input.employee_id)
    if (!cur) fail('not_found')
    const before: Record<string, string | null> = {}, after: Record<string, string | null> = {}
    let departmentId: string | null | undefined
    for (const k of EMP_KEYS) {
      const v = input[k]
      if (v === undefined) continue
      let nv = v === null ? null : clean(v) || null
      if (k === 'email' && nv) nv = nv.toLowerCase()
      if (k === 'department') {
        if (nv === null) departmentId = null
        else {
          const { data } = await ctx.supabase.from('departments').select('id, name').eq('company_id', ctx.companyId).ilike('name', nv).limit(2)
          const d = (data ?? []) as { id: string; name: string }[]
          if (d.length !== 1) fail('department_not_found')
          departmentId = d[0].id; nv = d[0].name
        }
      }
      if (nv !== cur[k]) { before[k] = cur[k]; after[k] = nv }
    }
    if (!Object.keys(after).length) fail('nothing_to_change')
    const summary = `${ctx.locale === 'en' ? 'Update employee' : 'Actualizar empleado'} ${cur.name} · ${Object.keys(after).join(', ')}`
    const id = await propose(ctx, 'workforce_employee_update', summary, { target: { employee: cur.id, name: cur.name, ...(departmentId !== undefined ? { department_id: departmentId } : {}) }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', employee: cur.name, before, after }, { action_id: 'text', employee: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Not changed yet.' })
  },
})
type EmpView = { id: string; name: string; email: string | null; phone: string | null; position: string | null; department: string | null; department_id: string | null }
async function employeeOf(supabase: SupabaseClient, companyId: string, id: string): Promise<EmpView | null> {
  const { data } = await supabase.from('employees').select('id, first_name, last_name, email, phone, position, department_id, departments(name)').eq('company_id', companyId).eq('id', id).maybeSingle()
  if (!data) return null
  const r = data as unknown as { id: string; first_name: string; last_name: string; email: string | null; phone: string | null; position: string | null; department_id: string | null; departments: { name: string } | null }
  return { id: r.id, name: `${r.first_name} ${r.last_name}`, email: r.email, phone: r.phone, position: r.position, department: r.departments?.name ?? null, department_id: r.department_id }
}
const EmpVals = z.object({ email: z.string().max(200).nullable(), phone: z.string().max(40).nullable(), position: z.string().max(80).nullable(), department: z.string().max(80).nullable() }).partial().strict()
const EmpPayload = z.object({ target: z.object({ employee: z.uuid(), name: z.string().max(170), department_id: z.uuid().nullable().optional() }).strict(), before: EmpVals, after: EmpVals }).strict()

// ============================================================ payables: vendor-bill DRAFT (level 2)
const BillLine = z.object({ category_id: uuid, amount: z.string().regex(PRICE), description: z.string().max(200).optional() }).strict()
export const proposeBillDraft = def({
  name: 'propose_bill_draft',
  description: 'PROPOSE a vendor bill DRAFT (vendor and category ids from search_vendors; amounts as decimal strings). The user reviews and confirms; it is created as a DRAFT only — submitting for approval, approving and paying stay on the expenses screen.',
  schema: z.object({ vendor_id: uuid, invoice_number: z.string().max(60).optional(), bill_date: z.string().regex(DAY).optional(), due_date: z.string().regex(DAY).optional(),
    description: z.string().min(1).max(300), lines: z.array(BillLine).min(1).max(20) }).strict(),
  minTier: 'P1',
  allowed: (a) => a.perms['payables.create'] && kindEnabled(a, 'payables_bill_draft'),
  async run(ctx, input) {
    const vendor = await vendorOf(ctx, input.vendor_id)
    if (!vendor || vendor.status !== 'active') fail('not_found')
    const billDate = input.bill_date ?? ctx.today
    const due = input.due_date ?? billDate
    if (due < billDate) fail('due_before_bill_date')
    const { data: cats } = await ctx.supabase.from('expense_categories').select('id, name').eq('company_id', ctx.companyId).eq('status', 'active').in('id', input.lines.map((l) => l.category_id))
    const catName = new Map(((cats ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]))
    let total = 0
    const lines = input.lines.map((l) => {
      if (!catName.has(l.category_id)) fail('category_not_found')
      const c = toCents(l.amount)
      if (c <= 0) fail('invalid_amount')
      total += c
      return { category_id: l.category_id, amount_cents: String(c), description: clean(l.description) || null }
    })
    const review = { vendor: vendor.name, invoice_number: clean(input.invoice_number) || null, bill_date: billDate, due_date: due, description: clean(input.description),
      lines: input.lines.map((l) => `${catName.get(l.category_id)} ${money(toCents(l.amount))}`).join(' · '), total: money(total) }
    const summary = `${ctx.locale === 'en' ? 'Vendor bill draft' : 'Borrador de factura de suplidor'} · ${vendor.name} · ${money(total)}`
    const id = await propose(ctx, 'payables_bill_draft', summary, { review, bill: { vendor: vendor.id, number: review.invoice_number, bill_date: billDate, due_date: due, description: review.description, lines } })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'draft', ...review }, { action_id: 'text', vendor: 'text', total: 'money', bill_date: 'date', due_date: 'date' },
      { source: 'assistant_propose', complete: true, currency: ctx.currency, note: 'Created as a DRAFT only after Confirm; never submitted, approved or paid by the assistant.' })
  },
})
const BillPayload = z.object({
  review: z.record(z.string(), z.unknown()),
  bill: z.object({ vendor: z.uuid(), number: z.string().max(60).nullable(), bill_date: z.string().regex(DAY), due_date: z.string().regex(DAY), description: z.string().min(1).max(300),
    lines: z.array(z.object({ category_id: z.uuid(), amount_cents: z.string().regex(/^\d{1,15}$/), description: z.string().max(200).nullable() }).strict()).min(1).max(20) }).strict(),
}).strict()

// ============================================================ payables: vendor (level 3)
const VENDOR_KEYS = ['name', 'tax_id', 'email', 'phone', 'address'] as const
const VendorVals = z.object({ name: z.string().max(160).nullable(), tax_id: z.string().max(40).nullable(), email: z.string().max(200).nullable(), phone: z.string().max(40).nullable(), address: z.string().max(400).nullable() }).partial().strict()
const vendorInput = { name: z.string().min(1).max(160).optional(), tax_id: z.string().max(40).nullable().optional(), email: z.email().max(200).nullable().optional(),
  phone: z.string().max(40).nullable().optional(), address: z.string().max(400).nullable().optional() }
export const proposeVendor = def({
  name: 'propose_vendor',
  description: 'PROPOSE a new vendor (no vendor_id: name required) or a change to an existing one (vendor_id from search_vendors): name, tax id, email, phone, address. Bank or payment details are NOT handled here (screen only). The user sees BEFORE / AFTER and confirms.',
  schema: z.object({ vendor_id: uuid.optional(), ...vendorInput }).strict(),
  minTier: 'P1',
  allowed: (a) => (a.perms['payables.create'] && kindEnabled(a, 'payables_vendor_create')) || (a.perms['payables.manage'] && kindEnabled(a, 'payables_vendor_update')),
  async run(ctx, input) {
    const cur = input.vendor_id ? await vendorOf(ctx, input.vendor_id) : null
    if (input.vendor_id && !cur) fail('not_found')
    if (!cur) {
      if (!ctx.access.perms['payables.create'] || !kindEnabled(ctx.access, 'payables_vendor_create')) fail('forbidden')
      const name = clean(input.name)
      if (!name) fail('name_required')
      const { count } = await ctx.supabase.from('vendors').select('id', { count: 'exact', head: true }).eq('company_id', ctx.companyId).ilike('name', name)
      if ((count ?? 0) > 0) fail('vendor_exists')
    } else if (!ctx.access.perms['payables.manage'] || !kindEnabled(ctx.access, 'payables_vendor_update')) fail('forbidden')
    const before: Record<string, string | null> = {}, after: Record<string, string | null> = {}
    for (const k of VENDOR_KEYS) {
      const v = input[k]
      if (v === undefined) continue
      let nv = v === null ? null : clean(v) || null
      if (k === 'email' && nv) nv = nv.toLowerCase()
      if (k === 'name' && !nv) fail('name_required')
      if (nv !== (cur ? cur[k] : null)) { before[k] = cur ? cur[k] : null; after[k] = nv }
    }
    if (!Object.keys(after).length) fail('nothing_to_change')
    const kind = cur ? 'payables_vendor_update' : 'payables_vendor_create'
    const label = cur ? cur.name : after.name!
    const summary = cur ? `${ctx.locale === 'en' ? 'Update vendor' : 'Actualizar suplidor'} ${label} · ${Object.keys(after).join(', ')}` : `${ctx.locale === 'en' ? 'New vendor' : 'Nuevo suplidor'} ${label}`
    const id = await propose(ctx, kind, summary, { target: { vendor: cur?.id ?? null, name: label }, before, after })
    return out({ action_id: id, status: 'awaiting_user_confirmation', level: 'write', vendor: label, before, after }, { action_id: 'text', vendor: 'text' },
      { source: 'assistant_propose', complete: true, note: 'Not saved yet.' })
  },
})
const VendorPayload = z.object({ target: z.object({ vendor: z.uuid().nullable(), name: z.string().max(160) }).strict(), before: VendorVals, after: VendorVals }).strict()

// ============================================================ executors (after the user's confirmation; user's own session)
const done = (link: string, missing: string[] = []): ActionResult => ({ ok: true, link, missing })
const progressId = (ctx: ActionContext, key: string) => (typeof ctx.progress?.[key] === 'string' ? (ctx.progress[key] as string) : null)

export const actions = [
  defineAction({
    kind: 'inventory_po_draft', module: 'inventory', level: 'draft', permissions: ['inventory.operate'], payload: PoPayload,
    async execute(ctx, p) {
      const prev = progressId(ctx, 'po')
      if (prev) return done(`/inventory/purchase-orders/${prev}`)
      const { data, error } = await ctx.supabase.rpc('purchase_order_save', { target: ctx.companyId, po: null, vendor: p.po.vendor, branch: p.po.branch, p_expected: p.po.expected,
        p_notes: p.po.notes, lines: p.po.lines, expected_version: null })
      if (error || !data) return { ok: false, error: error ? dbError(error.message) : 'save_failed' }
      await ctx.saveProgress({ po: data as string })
      return done(`/inventory/purchase-orders/${data as string}`)
    },
  }),
  defineAction({
    kind: 'inventory_adjustment', module: 'inventory', level: 'write', permissions: ['inventory.operate'], payload: AdjPayload,
    async execute(ctx, p) {
      const t = p.target
      // idempotent by its key: a retry returns the same adjustment, so the stock check only guards the first attempt
      if (!ctx.progress) {
        const now = await stockOf(ctx.supabase, ctx.companyId, t.branch, t.item, t.variant)
        if (qty(now) !== p.before.on_hand) return { ok: false, error: 'changed_meanwhile' }
        await ctx.saveProgress({ started: true })
      }
      const { data, error } = await ctx.supabase.rpc('inventory_adjust', { target: ctx.companyId, branch: t.branch, location: null, p_kind: t.kind,
        lines: [{ item: t.item, variant: t.variant, qty: t.qty }], reason: p.after.reason, vendor: null, doc: null, idem: `ai:${ctx.actionId}` })
      if (error) return { ok: false, error: /REASON_REQUIRED/.test(error.message) ? 'reason_required' : dbError(error.message) }
      return done('/inventory/adjustments', (data as { status?: string } | null)?.status === 'pending' ? ['pending_approval'] : [])
    },
  }),
  defineAction({
    kind: 'inventory_reorder_update', module: 'inventory', level: 'write', permissions: ['inventory.approve'], payload: ReorderPayload,
    async execute(ctx, p) {
      const t = p.target
      const cur = await settingsOf(ctx.supabase, ctx.companyId, t.branch, t.item, t.variant)
      for (const [k, v] of Object.entries(p.before)) if (qtyOrNull(cur[k as (typeof SETTING_KEYS)[number]]) !== v) return { ok: false, error: 'changed_meanwhile' }
      const val = (k: (typeof SETTING_KEYS)[number]) => (k in p.after ? (p.after[k] ?? null) : qtyOrNull(cur[k]))
      const { error } = await ctx.supabase.rpc('inventory_item_settings_save', { target: ctx.companyId, branch: t.branch, item: t.item, variant: t.variant,
        p_min: num(val('min_qty')), p_max: num(val('max_qty')), p_reorder_point: num(val('reorder_point')), p_reorder_qty: num(val('reorder_qty')),
        p_vendor: cur.preferred_vendor_id, p_lead_days: cur.lead_time_days })
      if (error) return { ok: false, error: dbError(error.message) }
      return done(`/inventory/items/${t.item}`)
    },
  }),
  defineAction({
    kind: 'workforce_shift_create', module: 'workforce', level: 'write', permissions: ['workforce.manage'], payload: ShiftPayload,
    async execute(ctx, p) {
      const t = p.target
      const prev = progressId(ctx, 'shift')
      if (prev) return done('/workforce/schedule')
      const { count } = await ctx.supabase.from('work_shifts').select('id', { count: 'exact', head: true }).eq('employee_id', t.employee).lt('starts_at', t.ends_at).gt('ends_at', t.starts_at)
      if ((count ?? 0) > 0) return { ok: false, error: 'shift_overlaps' }
      const { data, error } = await ctx.supabase.from('work_shifts').insert({ company_id: ctx.companyId, employee_id: t.employee, starts_at: t.starts_at, ends_at: t.ends_at,
        break_minutes: t.break_minutes, notes: p.after.notes }).select('id').single()
      if (error || !data) return { ok: false, error: error ? dbError(error.message) : 'save_failed' }
      await ctx.saveProgress({ shift: (data as { id: string }).id })
      return done('/workforce/schedule')
    },
  }),
  defineAction({
    kind: 'workforce_employee_update', module: 'workforce', level: 'write', permissions: ['workforce.manage'], payload: EmpPayload,
    async execute(ctx, p) {
      const cur = await employeeOf(ctx.supabase, ctx.companyId, p.target.employee)
      if (!cur) return { ok: false, error: 'not_found' }
      for (const [k, v] of Object.entries(p.before)) if (cur[k as (typeof EMP_KEYS)[number]] !== v) return { ok: false, error: 'changed_meanwhile' }
      const row: Record<string, string | null> = {}
      for (const k of ['email', 'phone', 'position'] as const) if (k in p.after) row[k] = p.after[k] ?? null
      if ('department' in p.after) row.department_id = p.target.department_id ?? null
      const { data, error } = await ctx.supabase.from('employees').update(row).eq('company_id', ctx.companyId).eq('id', cur.id).select('id')
      if (error || !data?.length) return { ok: false, error: error ? dbError(error.message) : 'forbidden' }
      return done(`/workforce/employees/${cur.id}`)
    },
  }),
  defineAction({
    kind: 'payables_bill_draft', module: 'payables', level: 'draft', permissions: ['payables.create'], payload: BillPayload,
    async execute(ctx, p) {
      const b = p.bill
      // bill_save_draft is idempotent by its key: a retry returns the same draft
      const { data, error } = await ctx.supabase.rpc('bill_save_draft', { target: ctx.companyId, bill: null, vendor: b.vendor, invoice_number: b.number, bill_date: b.bill_date,
        due_date: b.due_date, description: b.description, notes: null, lines: b.lines, idempotency_key: `ai:${ctx.actionId}` })
      if (error || !data) return { ok: false, error: error ? (/VENDOR_INVALID/.test(error.message) ? 'not_found' : dbError(error.message)) : 'save_failed' }
      return done(`/payables/${data as string}`)
    },
  }),
  defineAction({
    kind: 'payables_vendor_create', module: 'payables', level: 'write', permissions: ['payables.create'], payload: VendorPayload,
    async execute(ctx, p) {
      const prev = progressId(ctx, 'vendor')
      if (prev) return done(`/payables/vendors/${prev}`)
      const name = p.after.name
      if (!name) return { ok: false, error: 'invalid_payload' }
      const { count } = await ctx.supabase.from('vendors').select('id', { count: 'exact', head: true }).eq('company_id', ctx.companyId).ilike('name', name)
      if ((count ?? 0) > 0) return { ok: false, error: 'vendor_exists' }
      const { data, error } = await ctx.supabase.from('vendors').insert({ company_id: ctx.companyId, name, tax_id: p.after.tax_id ?? null, email: p.after.email ?? null,
        phone: p.after.phone ?? null, address: p.after.address ?? null }).select('id').single()
      if (error || !data) return { ok: false, error: error ? dbError(error.message) : 'save_failed' }
      await ctx.saveProgress({ vendor: (data as { id: string }).id })
      return done(`/payables/vendors/${(data as { id: string }).id}`)
    },
  }),
  defineAction({
    kind: 'payables_vendor_update', module: 'payables', level: 'write', permissions: ['payables.manage'], payload: VendorPayload,
    async execute(ctx, p) {
      if (!p.target.vendor) return { ok: false, error: 'invalid_payload' }
      const cur = await vendorOf(ctx, p.target.vendor)
      if (!cur) return { ok: false, error: 'not_found' }
      for (const [k, v] of Object.entries(p.before)) if (cur[k as (typeof VENDOR_KEYS)[number]] !== v) return { ok: false, error: 'changed_meanwhile' }
      const row: Record<string, string | null> = {}
      for (const k of VENDOR_KEYS) if (k in p.after) row[k] = p.after[k] ?? null
      if ('name' in row && !row.name) return { ok: false, error: 'invalid_payload' }
      const { data, error } = await ctx.supabase.from('vendors').update(row).eq('company_id', ctx.companyId).eq('id', cur.id).select('id')
      if (error || !data?.length) return { ok: false, error: error ? dbError(error.message) : 'forbidden' }
      return done(`/payables/vendors/${cur.id}`)
    },
  }),
]
