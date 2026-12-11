#!/usr/bin/env node
/**
 * BusinessAI Assistant — operations actions (draft 0049) in the browser, LOCAL stack only, drafts 0046 + 0047 + 0049
 * applied. The real code path (SDK, tool loop, permissions, RLS, assistant_propose / assistant_decide, the module
 * functions) against the local Messages-API TEST DOUBLE. It checks that:
 *   - level 2: a purchase-order draft and a vendor-bill draft are shown with their review (vendor, lines, total);
 *     Confirm creates them as DRAFTS only (never submitted, approved, received or paid);
 *   - level 3: stock adjustment (BEFORE / AFTER stock; posted once; refused if the stock changed meanwhile), reorder
 *     settings, a shift (an overlapping one is refused before any proposal), an employee's position, a new vendor and
 *     a vendor's phone: nothing changes before the Confirm tap;
 *   - a member is offered only what the role allows; another company cannot reach company A's records;
 *   - no payment, bill payment, payroll run or membership is created.
 *
 *   npm run build && PSQL=… DB=ba_e2e_ops bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_ops -f supabase/migrations/0046_assistant_action_kinds.sql -f supabase/migrations/0047_assistant_writes.sql -f supabase/migrations/0049_assistant_operations.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_ops node e2e/assistant-operations.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3900)
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'
const VENDOR = 'e5000000-0000-4000-8000-000000000001'
const EMP = 'e6000000-0000-4000-8000-000000000001'
const OPS = ['propose_purchase_order_draft', 'propose_stock_adjustment', 'propose_reorder_settings', 'propose_shift', 'propose_employee_update', 'propose_bill_draft', 'propose_vendor']

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null, double = null

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_ops',
    nextEnv: { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ke2e:${SERVER_SECRET}` } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const MONEY = ['payments', 'payroll_runs', 'memberships', 'bill_payments', 'invitations']
  const snapshot = async () => (await Promise.all(MONEY.map((t) => count(t)))).join('/')

  async function session(email) {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
    await page.getByTestId('assistant-fab').click(); await page.getByTestId('assistant-panel').waitFor(); await page.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
    return { ctx, page }
  }
  async function ask(page, question) {
    last = question.slice(0, 80)
    const before = await page.getByTestId('assistant-answer').count()
    const input = page.locator('textarea[id^="assistant-input"]').first()
    await input.fill(question); await input.press('Enter')
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="assistant-answer"]').length > n && !document.querySelector('[data-testid="assistant-live"]'), before, { timeout: 40000 }).catch(() => {})
    return (await page.getByTestId('assistant-answer').allInnerTexts()).at(-1) ?? ''
  }
  const call = (page, tool, args) => ask(page, `herramienta ${tool} ${JSON.stringify(args)}`)
  const offered = () => (double.log.at(-2)?.body?.tools ?? []).map((t) => t.name)
  const card = (page) => page.getByTestId('assistant-action').last()
  const lastAction = async (company = CO) => (await db(`assistant_actions?company_id=eq.${company}&order=created_at.desc&limit=1&select=id,kind,level,status,error,result,payload`))[0]
  async function tap(page, name) {
    await card(page).getByRole('button', { name }).click()
    await page.waitForFunction(() => { const c = [...document.querySelectorAll('[data-testid="assistant-action"]')].at(-1); return c && !['confirmed', 'executing', 'proposed'].includes(c.dataset.status) }, null, { timeout: 30000 }).catch(() => {})
    return card(page).getAttribute('data-status')
  }

  // ------------------------------------------------------------ setup (database owner / module functions; fictitious data)
  last = 'setup'
  check((await admin('/rpc/assistant_enabled_kinds', { method: 'POST', body: '{}' })).ok, 'setup: draft 0049 is applied (assistant_enabled_kinds exists)')
  check((await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ke2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the server key is registered')
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })
  const BR = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'San Juan', code: 'SJU' }) })))?.[0]?.id
  const ITEM = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'INV-7', p_name: 'Tornillo galvanizado', p_description: null, p_kind: 'product', p_unit: 'caja',
    p_price_cents: 1200, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  const CAT = (await db(`expense_categories?company_id=eq.${CO}&status=eq.active&select=id&order=name&limit=1`))[0]?.id
  check(!!BR && !!ITEM && !!CAT, 'setup: one branch, a stocked product, an expense category, the seed vendor and employee', `${BR} ${ITEM} ${CAT}`)
  const before = await snapshot()
  const stock = async () => Number((await db(`inventory_stock?branch_id=eq.${BR}&item_id=eq.${ITEM}&select=on_hand`))[0]?.on_hand ?? 0)

  const { ctx: oc, page: o } = await session('owner@e2e.local')

  // ------------------------------------------------------------ level 2: purchase-order draft
  const posBefore = await count('purchase_orders')
  await call(o, 'propose_purchase_order_draft', { vendor_id: VENDOR, lines: [{ item_id: ITEM, qty: '10', unit_cost: '4.50' }] })
  let a = await lastAction()
  const review = await card(o).getByTestId('assistant-review').innerText().catch(() => '')
  check(OPS.every((n) => offered().includes(n)) && offered().includes('search_vendors'), 'the owner is offered the eight operations tools (0049 applied)', offered().filter((n) => n.startsWith('propose_') || n === 'search_vendors').join(','))
  check(a?.kind === 'inventory_po_draft' && a?.level === 'draft' && /Proveedor E2E/.test(review) && /45\.00/.test(review) && /INV-7/.test(review),
    'PO draft: the card shows vendor, line (10 × INV-7 @ 4.50) and total 45.00', review.slice(0, 200))
  check(await count('purchase_orders') === posBefore, 'PO draft: nothing is created before Confirm')
  let st = await tap(o, 'Confirmar')
  const po = (await db(`purchase_orders?company_id=eq.${CO}&order=created_at.desc&limit=1&select=id,status,vendor_id,branch_id,purchase_order_lines(qty_ordered,unit_cost_cents)`))[0]
  check(st === 'executed' && po?.status === 'draft' && po?.branch_id === BR && Number(po?.purchase_order_lines?.[0]?.unit_cost_cents) === 450 && Number(po?.purchase_order_lines?.[0]?.qty_ordered) === 10,
    'PO draft: Confirm creates ONE purchase order in status draft (10 at 4.50 cents-exact)', JSON.stringify(po))

  // ------------------------------------------------------------ level 3: stock adjustment
  await call(o, 'propose_stock_adjustment', { item_id: ITEM, kind: 'adjustment_in', qty: '12', reason: 'Conteo inicial del almacén' })
  a = await lastAction()
  const ba = await card(o).getByTestId('assistant-before-after').innerText().catch(() => '')
  check(a?.kind === 'inventory_adjustment' && a?.level === 'write' && /\b0\b/.test(ba) && /\b12\b/.test(ba) && await stock() === 0, 'adjustment: BEFORE 0 / AFTER 12 shown; stock unchanged before Confirm', ba.slice(0, 200))
  st = await tap(o, 'Confirmar')
  check(st === 'executed' && await stock() === 12, 'adjustment: Confirm posts it once (owner approves inventory): stock 12', `${st} ${await stock()}`)
  await call(o, 'propose_stock_adjustment', { item_id: ITEM, kind: 'damaged', qty: '2', reason: 'Cajas mojadas' })
  await rpc('owner@e2e.local', 'inventory_adjust', { target: CO, branch: BR, location: null, p_kind: 'adjustment_out', lines: [{ item: ITEM, qty: '1' }], reason: 'Ajuste en pantalla', vendor: null, doc: null, idem: `screen-${randomBytes(4).toString('hex')}` })
  st = await tap(o, 'Confirmar')
  a = await lastAction()
  check(st === 'failed' && a?.error === 'changed_meanwhile' && await stock() === 11, 'adjustment: stock changed meanwhile → refused (changed_meanwhile), nothing posted twice', `${st} ${a?.error} ${await stock()}`)

  // ------------------------------------------------------------ level 3: reorder settings
  await call(o, 'propose_reorder_settings', { item_id: ITEM, reorder_point: '5', reorder_qty: '20' })
  st = await tap(o, 'Confirmar')
  const set = (await db(`inventory_item_settings?branch_id=eq.${BR}&item_id=eq.${ITEM}&select=reorder_point,reorder_qty`))[0]
  check(st === 'executed' && Number(set?.reorder_point) === 5 && Number(set?.reorder_qty) === 20, 'reorder: Confirm saves reorder point 5 and quantity 20', JSON.stringify(set))

  // ------------------------------------------------------------ level 3: shift and employee
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10)
  const shiftsBefore = await count('work_shifts', `employee_id=eq.${EMP}`)
  await call(o, 'propose_shift', { employee_id: EMP, day, start: '09:00', end: '17:00', break_minutes: 30 })
  check((await card(o).innerText()).includes('09:00') && await count('work_shifts', `employee_id=eq.${EMP}`) === shiftsBefore, 'shift: the card shows 09:00–17:00; nothing scheduled before Confirm')
  st = await tap(o, 'Confirmar')
  check(st === 'executed' && await count('work_shifts', `employee_id=eq.${EMP}`) === shiftsBefore + 1, 'shift: Confirm schedules exactly one shift')
  const actionsBefore = await count('assistant_actions', `company_id=eq.${CO}`)
  await call(o, 'propose_shift', { employee_id: EMP, day, start: '12:00', end: '20:00' })
  check(await count('assistant_actions', `company_id=eq.${CO}`) === actionsBefore, 'shift: an overlapping shift is refused before any proposal (shift_overlaps)')

  await call(o, 'propose_employee_update', { employee_id: EMP, position: 'Supervisora de turno' })
  st = await tap(o, 'Confirmar')
  const emp = (await db(`employees?id=eq.${EMP}&select=position,hourly_rate,status`))[0]
  check(st === 'executed' && emp?.position === 'Supervisora de turno' && emp?.status === 'active', 'employee: Confirm changes the position only (status / pay untouched)', JSON.stringify(emp))
  await call(o, 'propose_employee_update', { employee_id: EMP, hourly_rate: '99.00' })
  check(await count('assistant_actions', `company_id=eq.${CO}`) === actionsBefore + 1, 'employee: a pay-rate change is not even a valid input (no proposal)')

  // ------------------------------------------------------------ level 2: vendor-bill draft
  await call(o, 'propose_bill_draft', { vendor_id: VENDOR, invoice_number: 'PE-778', description: 'Materiales de oficina', lines: [{ category_id: CAT, amount: '125.50' }] })
  const bReview = await card(o).getByTestId('assistant-review').innerText().catch(() => '')
  check(/125\.50/.test(bReview) && /PE-778/.test(bReview), 'bill draft: the card shows vendor invoice PE-778 and total 125.50', bReview.slice(0, 200))
  st = await tap(o, 'Confirmar')
  const bill = (await db(`bills?company_id=eq.${CO}&vendor_invoice_number=eq.PE-778&select=status,total_cents,approved_at`))
  check(st === 'executed' && bill.length === 1 && bill[0].status === 'draft' && Number(bill[0].total_cents) === 12550, 'bill draft: Confirm creates ONE draft of 125.50 (not submitted, approved or paid)', JSON.stringify(bill))

  // ------------------------------------------------------------ level 3: vendors
  await call(o, 'propose_vendor', { name: 'Suplidora del Norte', email: 'Ventas@Norte.Example' })
  st = await tap(o, 'Confirmar')
  const nv = await db(`vendors?company_id=eq.${CO}&name=eq.Suplidora del Norte&select=id,email`)
  check(st === 'executed' && nv.length === 1 && nv[0].email === 'ventas@norte.example', 'vendor: Confirm creates it once (e-mail normalised)', JSON.stringify(nv))
  await call(o, 'propose_vendor', { name: 'suplidora del norte' })
  check(await count('assistant_actions', `company_id=eq.${CO}`) === actionsBefore + 3, 'vendor: a duplicate name is refused before any proposal')
  await call(o, 'propose_vendor', { vendor_id: VENDOR, phone: '787-555-0177' })
  check((await db(`vendors?id=eq.${VENDOR}&select=phone`))[0]?.phone !== '787-555-0177', 'vendor update: nothing changes before Confirm')
  st = await tap(o, 'Confirmar')
  check(st === 'executed' && (await db(`vendors?id=eq.${VENDOR}&select=phone`))[0]?.phone === '787-555-0177', 'vendor update: Confirm saves the new phone')
  await oc.close()

  // ------------------------------------------------------------ member and another company
  last = 'member'
  const perm = async (p) => (await json(await rpc('member@e2e.local', 'has_permission', { target: CO, permission: p }))) === true
  const m = await session('member@e2e.local')
  await ask(m.page, 'Cómo va el negocio')
  const mo = offered()
  const expected = { propose_purchase_order_draft: await perm('inventory.operate'), propose_stock_adjustment: await perm('inventory.operate'), propose_reorder_settings: await perm('inventory.approve'),
    propose_bill_draft: await perm('payables.create'), propose_shift: await perm('workforce.manage'), propose_employee_update: await perm('workforce.manage') }
  const wrong = Object.entries(expected).filter(([n, allowed]) => mo.includes(n) !== allowed).map(([n]) => n)
  check(wrong.length === 0, `member: offered exactly the operations its role allows (${OPS.filter((n) => mo.includes(n)).join(',') || 'none'})`, wrong.join(','))
  // a permission removed between the proposal and the Confirm tap: the action is refused when it runs (narrowed role, test only)
  if (expected.propose_purchase_order_draft) {
    last = 'member: permission removed before Confirm'
    const pos0 = await count('purchase_orders')
    await call(m.page, 'propose_purchase_order_draft', { vendor_id: VENDOR, lines: [{ item_id: ITEM, qty: '2', unit_cost: '4.50' }] })
    const pa = await lastAction()
    await admin('/role_permissions?role=eq.member&permission_key=eq.inventory.operate', { method: 'DELETE' })
    const pst = await tap(m.page, 'Confirmar')
    const pb = await lastAction()
    await admin('/role_permissions', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ role: 'member', permission_key: 'inventory.operate' }) })
    check(pa?.kind === 'inventory_po_draft' && pa?.status === 'proposed' && pst === 'failed' && pb?.error === 'forbidden' && await count('purchase_orders') === pos0,
      'member: permission removed after the proposal → Confirm is refused when it runs (forbidden); no purchase order created', `${pa?.kind}/${pa?.status} ${pst} ${pb?.error}`)
  }
  await m.ctx.close()

  last = 'other company'
  const x = await session('other@e2e.local')
  const otherCo = 'e2000000-0000-4000-8000-000000000002'
  const xBefore = await count('assistant_actions', `company_id=eq.${otherCo}`)
  await call(x.page, 'propose_vendor', { vendor_id: VENDOR, phone: '000' })
  await call(x.page, 'propose_stock_adjustment', { item_id: ITEM, branch_id: BR, kind: 'lost', qty: '5', reason: 'Prueba de aislamiento' })
  check(await count('assistant_actions', `company_id=eq.${otherCo}`) === xBefore && (await db(`vendors?id=eq.${VENDOR}&select=phone`))[0]?.phone === '787-555-0177' && await stock() === 11,
    'another company: company A\'s vendor and stock are not found; nothing proposed or changed')
  await x.ctx.close()

  check(await snapshot() === before, 'no payment, bill payment, payroll run, membership or invitation was created', `${before} → ${await snapshot()}`)
  check((await db(`bills?company_id=eq.${CO}&status=in.(approved,paid,pending_approval)&vendor_invoice_number=eq.PE-778&select=id`)).length === 0
    && (await db(`purchase_orders?company_id=eq.${CO}&status=neq.draft&select=id`)).length === 0, 'nothing the assistant created was submitted, approved, received or paid')
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
} finally {
  await browser.close()
  if (stack) {
    const serverErrors = stack.logs.next.split('\n').filter((l) => /Error|⨯/.test(l) && !/NEXT_REDIRECT|NEXT_NOT_FOUND/.test(l))
    check(serverErrors.length === 0, 'no server errors in the Next.js log', serverErrors.slice(0, 5).join(' | '))
    await stack.stop()
  }
  if (double) await double.stop?.()
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
