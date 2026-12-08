#!/usr/bin/env node
/**
 * The modules working TOGETHER with every local draft applied (0046–0051), LOCAL stack only. One business day:
 *   - the accountant turns on perpetual inventory (opening entry, reconciled); a member's sale posts cost of sales;
 *   - the bell shows the past-due invoice; the automatic pass (/api/cron/run) marks it overdue — nothing posted, no
 *     e-mail — and the automation page lists the run;
 *   - the activity log shows the scheduler, receivables (marked overdue), accounting (inventory ledger on) and
 *     inventory events, newest first; a member sees no scheduler or accounting rows (no permission);
 *   - an overdue invoice is still paid normally from the payments screen; the bell then drops it;
 *   - another company sees none of it; no console or server errors.
 *
 *   npm run build && PSQL=… DB=ba_e2e_int bash e2e/local-stack/db.sh
 *   for d in 0046_assistant_action_kinds 0047_assistant_writes 0048_scheduler 0049_assistant_operations 0050_scheduler_controls 0051_inventory_ledger; do
 *     psql … -d ba_e2e_int -f supabase/migrations/$d.sql; done
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_int node e2e/platform-integration.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 4020)
const CRON_SECRET = randomBytes(32).toString('hex')
const CO = 'e2000000-0000-4000-8000-000000000001', CO_B = 'e2000000-0000-4000-8000-000000000002'
const INV = 'e4000000-0000-4000-8000-000000000001'   // seed invoice: 1,500.00, 500.00 paid, due 30 days ago

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_int',
    serviceRole: true, nextEnv: { CRON_SECRET } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const status = async () => (await db(`documents?id=eq.${INV}&select=status`))[0]?.status

  async function session(email) {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    return { ctx, page }
  }
  const snap = (page) => page.evaluate(() => location.href + '|' + (document.querySelector('main')?.innerText ?? ''))
  const submit = async (page, testid) => {
    const before = await snap(page)
    await page.getByTestId(testid).click()
    await page.waitForFunction((b) => location.href + '|' + (document.querySelector('main')?.innerText ?? '') !== b, before, { timeout: 20000 }).catch(() => {})
    await page.waitForLoadState('networkidle')
  }
  const bell = async (page) => {
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
    await page.getByRole('button', { name: /Notificaciones|Notifications/ }).first().click()
    const panel = page.getByRole('dialog', { name: /Notificaciones|Notifications/ })
    await panel.waitFor({ timeout: 5000 })
    return panel.innerText()
  }
  const activity = async (page) => {
    await page.goto(`${BASE}/settings/activity`, { waitUntil: 'networkidle' })
    return page.getByTestId('activity-row').evaluateAll((rs) => rs.map((r) => ({ module: r.getAttribute('data-module'), at: r.querySelector('time')?.getAttribute('datetime') ?? '', text: r.textContent ?? '' })))
  }
  const overdueCount = async () => (await db(`documents?company_id=eq.${CO}&document_type=eq.invoice&status=in.(sent,overdue)&due_date=lt.${new Date().toISOString().slice(0, 10)}&select=id`)).length
  const cents = async (page, id) => Number(await page.getByTestId(id).getAttribute('data-cents'))

  // ------------------------------------------------------------ setup: ledger, a branch and 10 boxes at 4.50
  last = 'setup'
  check((await admin('/rpc/assistant_enabled_kinds', { method: 'POST', body: '{}' })).ok && (await db('scheduler_settings?limit=1')) !== null, 'setup: drafts 0046–0051 are applied together')
  await rpc('owner@e2e.local', 'ledger_init', { target: CO })
  const BR = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'Tienda', code: 'TDA' }) })))?.[0]?.id
  const ITEM = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'PI-1', p_name: 'Bombilla LED', p_description: null, p_kind: 'product', p_unit: 'unidad',
    p_price_cents: 900, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  const adj = await json(await rpc('owner@e2e.local', 'inventory_adjust', { target: CO, branch: BR, location: null, p_kind: 'opening', lines: [{ item: ITEM, qty: '10', unit_cost: '450' }],
    reason: 'Inventario inicial', vendor: null, doc: null, idem: `pi-open-${randomBytes(4).toString('hex')}` }))
  check(!!BR && !!ITEM && adj?.status === 'approved' && await status() === 'sent', 'setup: branch, 10 units at 4.50, the seed invoice is issued and 30 days past due')
  const bEvents = await count('scheduler_runs', `company_id=eq.${CO_B}`)

  // ------------------------------------------------------------ accounting: perpetual inventory on, then a member's sale
  last = 'accounting'
  const o = await session('owner@e2e.local')
  await o.page.goto(`${BASE}/accounting/inventory`, { waitUntil: 'networkidle' })
  await o.page.getByTestId('inventory-ledger-confirm').check()
  await submit(o.page, 'inventory-ledger-submit')
  check(await o.page.getByTestId('inventory-ledger-status').getAttribute('data-enabled') === 'true' && await cents(o.page, 'inventory-difference') === 0, 'accounting: inventory ledger ON, opening 45.00, reconciled')
  const sale = await json(await rpc('member@e2e.local', 'inventory_move', { target: CO, branch: BR, location: null, p_kind: 'sale', lines: [{ item: ITEM, qty: '4' }], reason: 'Venta mostrador', doc: null,
    idem: `pi-sale-${randomBytes(4).toString('hex')}` }))
  await o.page.goto(`${BASE}/accounting/inventory`, { waitUntil: 'networkidle' })
  check(Array.isArray(sale?.movements) && await cents(o.page, 'inventory-cogs') === 1800 && await cents(o.page, 'inventory-difference') === 0, 'inventory → accounting: the member’s sale of 4 posts cost of sales 18.00, still reconciled')

  // ------------------------------------------------------------ bell → scheduler → bell
  last = 'scheduler'
  const n0 = await overdueCount()
  check(/factura(s)? de cliente(s)? (está|están) vencida/.test(await bell(o.page)), 'bell: the past-due invoice is announced before the pass')
  const ledgerNonInv = () => count('journal_entries', `company_id=eq.${CO}&source=not.in.(inventory,inventory_opening)`)
  const l0 = await ledgerNonInv()
  const r = await fetch(`${BASE}/api/cron/run`, { headers: { authorization: `Bearer ${CRON_SECRET}` } })
  const out = await json(r)
  check(r.status === 200 && out?.jobs?.some((j) => j.job === 'invoices_overdue') && await status() === 'overdue' && await ledgerNonInv() === l0,
    'scheduler: the automatic pass marks the invoice overdue and posts nothing', JSON.stringify(out?.jobs))
  check(/factura(s)? de cliente(s)? (está|están) vencida/.test(await bell(o.page)) && await overdueCount() === n0, 'bell: the now-overdue invoice is still announced (same count)')
  await o.page.goto(`${BASE}/settings/automation`, { waitUntil: 'networkidle' })
  check(!/ninguna registrada/.test(await o.page.getByTestId('automation-last-pass').innerText()) && await o.page.getByTestId('automation-run').count() >= 1, 'automation page: the pass is listed')

  // ------------------------------------------------------------ activity log
  last = 'activity'
  const rows = await activity(o.page)
  const mods = new Set(rows.map((x) => x.module))
  const sorted = rows.every((x, i) => i === 0 || rows[i - 1].at >= x.at)
  check(['scheduler', 'receivables', 'accounting', 'inventory'].every((m) => mods.has(m)) && sorted, 'activity: scheduler, receivables, accounting and inventory events, newest first', [...mods].join(','))
  const schedRow = await o.page.locator('[data-testid="activity-row"][data-module="scheduler"] a').first().getAttribute('href').catch(() => null)
  check(schedRow === null || schedRow.startsWith('/settings/automation'), 'activity: a scheduler row links to the automation page', String(schedRow))
  const m = await session('member@e2e.local')
  const mrows = await activity(m.page)
  const allowed = async (p) => (await json(await rpc('member@e2e.local', 'has_permission', { target: CO, permission: p }))) === true
  const expectSched = await allowed('company.settings.manage'), expectAcc = await allowed('accounting.view')
  check(mrows.some((x) => x.module === 'scheduler') === expectSched && mrows.some((x) => x.module === 'accounting') === expectAcc,
    'activity: a member sees scheduler / accounting rows only with the permission', `${expectSched}/${expectAcc}`)
  await m.ctx.close()

  // ------------------------------------------------------------ an overdue invoice is paid as usual
  last = 'payment'
  const p0 = await count('payments', `document_id=eq.${INV}`)
  await o.page.goto(`${BASE}/payments/new?document=${INV}`, { waitUntil: 'networkidle' })
  await o.page.locator('input[name="amount"]').fill('1000.00')
  await o.page.locator('select[name="method"]').selectOption('check')
  const create = o.page.locator('input[name="create_receipt"]')
  if (await create.count()) await create.uncheck()
  await Promise.all([o.page.waitForURL(/\/documents\/.*done=payment/, { timeout: 30000 }).catch(() => {}), o.page.getByRole('button', { name: 'Registrar pago' }).click()])
  check(await count('payments', `document_id=eq.${INV}`) === p0 + 1 && await status() === 'paid', 'payments: the overdue invoice is paid in full from the screen and becomes paid', await status())
  check(await overdueCount() === n0 - 1, 'bell source: one overdue invoice less')
  await o.ctx.close()

  // ------------------------------------------------------------ another company
  last = 'other company'
  const x = await session('other@e2e.local')
  const xrows = await activity(x.page)
  check(!xrows.some((r) => /Bombilla|PI-1/.test(r.text)) && await count('scheduler_runs', `company_id=eq.${CO_B}`) >= bEvents, 'another company: none of company A’s events in its log')
  await x.page.goto(`${BASE}/accounting/inventory`, { waitUntil: 'networkidle' })
  check(await x.page.getByTestId('inventory-ledger-status').getAttribute('data-enabled').catch(() => 'false') === 'false', 'another company: its inventory ledger is still OFF')
  await x.ctx.close()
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
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
