#!/usr/bin/env node
/**
 * Perpetual inventory in the ledger (/accounting/inventory, draft 0051), LOCAL stack only. It checks that:
 *   - it starts OFF and a stock receipt posts nothing; the page shows the book value and the difference;
 *   - turning it on needs the explicit confirmation; with it, the opening entry is posted against the chosen account
 *     and the difference becomes 0;
 *   - a sale (by a member, through the inventory function) posts cost of sales at average cost; the page shows it and
 *     stays reconciled; the journal lists the entry;
 *   - a member cannot open the page's controls; turning it off posts nothing more;
 *   - no console or server errors.
 *
 *   npm run build && PSQL=… DB=ba_e2e_il bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_il -f supabase/migrations/0051_inventory_ledger.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_il node e2e/inventory-ledger.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 4000)
const CO = 'e2000000-0000-4000-8000-000000000001'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_il' })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const invEntries = () => count('journal_entries', `company_id=eq.${CO}&source=in.(inventory,inventory_opening)`)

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
  const open = (page) => page.goto(`${BASE}/accounting/inventory`, { waitUntil: 'networkidle' })
  const cents = async (page, id) => Number(await page.getByTestId(id).getAttribute('data-cents'))
  const snap = (page) => page.evaluate(() => location.href + '|' + (document.querySelector('main')?.innerText ?? ''))
  const submit = async (page) => {
    const before = await snap(page)
    await page.getByTestId('inventory-ledger-submit').click()
    await page.waitForFunction((b) => location.href + '|' + (document.querySelector('main')?.innerText ?? '') !== b, before, { timeout: 20000 }).catch(() => {})
    await page.waitForLoadState('networkidle')
  }

  // ------------------------------------------------------------ setup: a branch and 10 boxes at 4.50 (owner, auto-approved)
  last = 'setup'
  await rpc('owner@e2e.local', 'ledger_init', { target: CO })
  const BR = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'Almacén', code: 'ALM' }) })))?.[0]?.id
  const ITEM = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'IL-9', p_name: 'Caja de tornillos', p_description: null, p_kind: 'product', p_unit: 'caja',
    p_price_cents: 1200, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  const adj = await json(await rpc('owner@e2e.local', 'inventory_adjust', { target: CO, branch: BR, location: null, p_kind: 'opening', lines: [{ item: ITEM, qty: '10', unit_cost: '450' }],
    reason: 'Inventario inicial', vendor: null, doc: null, idem: `il-open-${randomBytes(4).toString('hex')}` }))
  check(!!BR && !!ITEM && adj?.status === 'approved', 'setup: a branch and 10 boxes at 4.50 (opening, approved)', JSON.stringify(adj))
  check(await invEntries() === 0, 'OFF by default: the stock movement posted nothing')
  const paymentsBefore = await count('payments')

  // ------------------------------------------------------------ member
  last = 'member'
  const m = await session('member@e2e.local')
  await open(m.page)
  check(await m.page.getByTestId('inventory-ledger-form').count() === 0, 'member: no on / off controls')
  await m.ctx.close()

  // ------------------------------------------------------------ owner
  last = 'owner'
  const o = await session('owner@e2e.local')
  await open(o.page)
  check(await o.page.getByTestId('inventory-ledger-status').getAttribute('data-enabled') === 'false' && await cents(o.page, 'inventory-book-value') === 4500
    && await cents(o.page, 'inventory-difference') === 4500, 'owner: OFF, book value 45.00, difference 45.00')
  await submit(o.page)
  check(/casilla de confirmación/.test(await o.page.locator('main').innerText()) && await invEntries() === 0, 'turning it on without the confirmation is refused')
  await o.page.getByTestId('inventory-ledger-confirm').check()
  await submit(o.page)
  check(/activado/i.test(await o.page.locator('main').innerText()) && await o.page.getByTestId('inventory-ledger-status').getAttribute('data-enabled') === 'true'
    && await cents(o.page, 'inventory-difference') === 0 && await cents(o.page, 'inventory-ledger-balance') === 4500, 'with it: ON, opening 45.00 against owner’s equity, difference 0')

  last = 'sale'
  const sale = await json(await rpc('member@e2e.local', 'inventory_move', { target: CO, branch: BR, location: null, p_kind: 'sale', lines: [{ item: ITEM, qty: '3' }], reason: 'Venta', doc: null,
    idem: `il-sale-${randomBytes(4).toString('hex')}` }))
  await open(o.page)
  check(Array.isArray(sale?.movements) && await cents(o.page, 'inventory-cogs') === 1350 && await cents(o.page, 'inventory-difference') === 0,
    'a member’s sale of 3 posts cost of sales 13.50 and stays reconciled', JSON.stringify(sale))
  await o.page.goto(`${BASE}/accounting/journal`, { waitUntil: 'networkidle' })
  check(/Inventario \(costo\)|Costo de venta/.test(await o.page.locator('main').innerText()), 'the journal lists the cost-of-sales entry')

  last = 'off'
  await open(o.page)
  await submit(o.page)
  const n = await invEntries()
  await rpc('member@e2e.local', 'inventory_move', { target: CO, branch: BR, location: null, p_kind: 'sale', lines: [{ item: ITEM, qty: '1' }], reason: 'Venta', doc: null, idem: `il-sale-${randomBytes(4).toString('hex')}` })
  check(await o.page.getByTestId('inventory-ledger-status').getAttribute('data-enabled') === 'false' && await invEntries() === n, 'OFF: the next sale posts nothing; what was posted stays')
  check(await count('payments') === paymentsBefore, 'no payment was created')
  await o.ctx.close()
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
