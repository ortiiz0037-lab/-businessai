#!/usr/bin/env node
/**
 * Square, block 1 — END TO END against the LOCAL Square test double (e2e/local-stack/square-double.mjs).
 * No Square account, no Sandbox, no LIVE credential, no external call: every key below is random and made
 * for this run only, and the app reaches the double only because SQUARE_BASE_URL is a loopback http URL.
 * Passing this suite does NOT mean Square is finished: the real Sandbox has not been exercised.
 *
 * The real code paths: OAuth start / callback routes (permission, signed state bound to user + company, granted
 * scopes), the signed webhook route, the recovery job route, the server actions and the integrations page,
 * PostgREST + RLS + the 0044 / 0045 functions; with E2E_PROPOSAL_0055=1 also the local proposal 0055 (reconnect state).
 *
 *   npm run build && PSQL=… bash e2e/local-stack/db.sh
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 node e2e/square.auth.e2e.mjs
 */
import { createHash, randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startSquareDouble, MERCHANT } from './local-stack/square-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium, devices } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3600)
const CO = 'e2000000-0000-4000-8000-000000000001'
const EAN = '4006381333931'
const SERVER_SECRET = randomBytes(32).toString('base64'), TOKEN_KEY = randomBytes(32).toString('base64')
const APP = { id: `sq0idp-dbl-${randomBytes(6).toString('hex')}`, secret: `sq0csp-dbl-${randomBytes(16).toString('hex')}` }
const WEBHOOK_KEY = `dbl-whk-${randomBytes(12).toString('hex')}`, CRON = randomBytes(24).toString('hex')

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null, sq = null

try {
  const BASE_GUESS = `http://127.0.0.1:${PORT}`
  sq = await startSquareDouble({ port: PORT + 6, appId: APP.id, secret: APP.secret, webhookKey: WEBHOOK_KEY, webhookUrl: `${BASE_GUESS}/api/pos/webhooks/square`,
    redirectUri: `${BASE_GUESS}/api/pos/oauth/square/callback` })
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_fin',
    nextEnv: { POS_SERVER_KEYS: `kpe2e:${SERVER_SECRET}`, POS_TOKEN_KEYS: `tpe2e:${TOKEN_KEY}`, SQUARE_APPLICATION_ID: APP.id, SQUARE_APPLICATION_SECRET: APP.secret,
      SQUARE_BASE_URL: sq.url, SQUARE_WEBHOOK_SIGNATURE_KEY: WEBHOOK_KEY, SQUARE_WEBHOOK_URL: `${BASE_GUESS}/api/pos/webhooks/square`, POS_CRON_SECRET: CRON } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const dbl = (path, body) => fetch(`${sq.url}/_double/${path}`, { method: 'POST', body: JSON.stringify(body ?? {}) }).then((r) => r.json())
  const sqCalls = async (pred) => (await dbl('state')).log.filter(pred)
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Puerto_Rico', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())

  async function session(email, opts = {}) {
    const ctx = await browser.newContext({ ...opts })
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource.*(401|404)/.test(m.text())) consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    return { ctx, page }
  }
  async function open(page, path) { const r = await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' }); last = page.url().replace(BASE, ''); return { status: r?.status() ?? 0, body: await page.locator('body').innerText() } }
  const params = (page) => Object.fromEntries(new URL(page.url()).searchParams)
  const submitIn = async (page, locator) => {
    const before = page.url()
    await Promise.all([page.waitForURL((u) => u.href !== before && (u.searchParams.has('done') || u.searchParams.has('error')), { timeout: 30000 }).catch(() => {}), locator.click()])
    await page.waitForLoadState('networkidle'); last = page.url().replace(BASE, ''); return page.locator('body').innerText()
  }
  const onHand = async (branch, item) => Number((await db(`inventory_stock?branch_id=eq.${branch}&item_id=eq.${item}&variant_key=eq.00000000-0000-0000-0000-000000000000&select=on_hand`))[0]?.on_hand ?? 0)
  const event = async (eventId) => (await db(`pos_sync_events?event_key=eq.sq:${eventId}&select=id,status,last_error,attempts,company_id,sale_id`))[0]
  const sale = async (ext) => (await db(`pos_sales?company_id=eq.${CO}&external_id=eq.${ext}&select=id,status,total_cents,refunded_cents,inventory_status`))[0]
  const refunds = async (ext) => db(`pos_refunds?company_id=eq.${CO}&external_id=eq.${ext}&select=id,amount_cents,restock,sale_id`)
  const integ = async () => (await db(`pos_integrations?company_id=eq.${CO}&provider=eq.square&select=id,status,environment,external_account_id,settings,error_code&order=created_at.desc`))[0]
  const recover = (auth = `Bearer ${CRON}`) => fetch(`${BASE}/api/pos/recover`, { method: 'POST', headers: { authorization: auth } })
  const backdate = (id) => admin(`/pos_sync_events?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ received_at: new Date(Date.now() - 10 * 60_000).toISOString() }) })

  // Square fixtures (documented shapes)
  const L = (uid, variation, name, qty, unit, tax = 0) => ({ uid, catalog_object_id: variation, name, quantity: String(qty), base_price_money: { amount: unit, currency: 'USD' },
    total_discount_money: { amount: 0, currency: 'USD' }, total_tax_money: { amount: tax, currency: 'USD' }, total_money: { amount: qty * unit + tax, currency: 'USD' } })
  const ORDER = (id, lines, { state = 'COMPLETED', loc = 'LOC-SJ' } = {}) => {
    const total = lines.reduce((s, l) => s + l.total_money.amount, 0)
    return { id, location_id: loc, state, closed_at: new Date().toISOString(), source: { name: 'Square POS (doble)' }, line_items: lines, total_money: { amount: total, currency: 'USD' },
      tenders: state === 'OPEN' ? [] : [{ id: `T-${id}`, type: 'CARD', amount_money: { amount: total, currency: 'USD' }, payment_id: `PAY-${id}`, card_details: { card: { card_brand: 'VISA', last_4: '1111' } } }] }
  }
  const putOrder = (o) => dbl('order', { order: o }).then((r) => r.order)
  const orderHook = (o) => dbl('webhook', { type: 'order.updated', object: { type: 'order', id: o.id, payload: { order_updated: { order_id: o.id, version: o.version, state: o.state } } } })
  const refundHook = (id, orderId, type = 'refund.created') => dbl('webhook', { type, object: { type: 'refund', id, payload: { refund: { id, order_id: orderId, status: 'COMPLETED' } } } })

  // ---------------------------------------------------------------- setup (database owner + the company's catalog)
  check((await admin('/rpc/pos_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'kpe2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the POS server key is registered in the local database')
  const branch = async (name, code) => (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name, code }) })))?.[0]?.id
  const SJ = await branch('San Juan', 'SJU'), PO = await branch('Ponce', 'PCE')
  const item = async (code, name, price, track) => (await json(await rpc('admin@e2e.local', 'catalog_save', { target: CO, item: null, p_code: code, p_name: name, p_description: null, p_kind: 'product',
    p_unit: 'unidad', p_price_cents: price, p_tax_rate: null, p_track_inventory: track, expected_version: null })))?.[0]?.id
  const CAF = await item('CAF-1', 'Café molido regular', 1000, true), TE = await item('TE-1', 'Té en caja', 500, false), GAL = await item('GAL-1', 'Galletas', 300, false)
  check(SJ && PO && CAF && TE && GAL && (await rpc('admin@e2e.local', 'catalog_barcode_add', { item: TE, variant: null, p_code: EAN, p_symbology: 'ean13', p_primary: true })).status < 300,
    'setup: two branches, three products (the tea has a barcode)')
  check((await rpc('admin@e2e.local', 'inventory_adjust', { target: CO, branch: SJ, location: null, p_kind: 'opening', lines: [{ item: CAF, qty: '10', unit_cost: '400' }], reason: 'Inicial', vendor: null, doc: null,
    idem: 'e2e-sq-open-1' })).status < 300, 'setup: 10 units of coffee in San Juan')

  const { page: a } = await session('admin@e2e.local')
  const { page: mem } = await session('member@e2e.local')

  // ================================================================ 5 · OAuth hardening
  {
    let r = await open(a, '/pos/integrations')
    check(r.status === 200 && await a.getByRole('link', { name: 'Conectar Square' }).isVisible(), 'the integrations page offers "Conectar Square" (test double configured)')
    await mem.goto(`${BASE}/api/pos/oauth/square/start`); await mem.waitForLoadState('networkidle')
    check(params(mem).error === 'forbidden' && (await sqCalls((c) => c.path === '/oauth2/authorize')).length === 0, 'OAuth start: a member without pos.manage is refused before reaching Square')
    r = await open(mem, '/pos/integrations')
    check(/Solo quien administra/.test(r.body) && !(await mem.getByRole('link', { name: 'Conectar Square' }).count()), 'a member does not see the integrations or the connect button')

    await dbl('consent', { mode: 'deny' })
    await a.getByRole('link', { name: 'Conectar Square' }).click(); await a.waitForURL(/error=/, { timeout: 20000 }); await a.waitForLoadState('networkidle')
    check(params(a).error === 'pos_oauth_denied' && !(await integ()), 'OAuth: the merchant declines on Square → nothing stored, a clear message', a.url())
    await dbl('consent', { mode: 'scopes_missing' })
    await open(a, '/pos/integrations'); await a.getByRole('link', { name: 'Conectar Square' }).click(); await a.waitForURL(/error=/, { timeout: 20000 }); await a.waitForLoadState('networkidle')
    check(params(a).error === 'pos_oauth_scopes' && /permisos de lectura/.test(await a.locator('body').innerText()) && !(await integ()), 'OAuth: a grant without the payouts scope is refused (granted scopes are checked)')
    await dbl('consent', { mode: 'scopes_excess' })
    await open(a, '/pos/integrations'); await a.getByRole('link', { name: 'Conectar Square' }).click(); await a.waitForURL(/error=/, { timeout: 20000 }); await a.waitForLoadState('networkidle')
    check(params(a).error === 'pos_oauth_scopes_excess' && !(await integ()), 'OAuth: a grant with a write scope is refused (read only)')

    const exchanges = async () => (await sqCalls((c) => c.path === '/oauth2/token' && c.grant === 'authorization_code')).length
    const before = await exchanges()
    await a.goto(`${BASE}/api/pos/oauth/square/callback?code=sq0cgb-forged&state=forged-state`); await a.waitForLoadState('networkidle')
    check(params(a).error === 'pos_integration_invalid' && await exchanges() === before, 'OAuth: a callback without the signed state cookie is refused before the code is exchanged')

    await dbl('consent', { mode: 'approve' })
    await open(a, '/pos/integrations'); await a.getByRole('link', { name: 'Conectar Square' }).click(); await a.waitForURL(/done=|error=/, { timeout: 20000 }); await a.waitForLoadState('networkidle')
    const cb = (await sqCalls((c) => c.path === '/oauth2/authorize')).length
    const it = await integ()
    check(params(a).done === 'square' && it?.status === 'active' && it.environment === 'test_double' && it.external_account_id === MERCHANT, 'OAuth: the admin connects Square (test double): active, labelled test_double', `${a.url()} ${JSON.stringify(it)}`)
    check(it?.settings?.locations?.length === 2 && it.settings.scopes?.includes('PAYOUTS_READ') && !JSON.stringify(it).includes('EAAAdbl') && !JSON.stringify(it).includes('EQAAdbl'),
      'the locations and granted scopes are saved; no token in any readable column (encrypted in ba_private)')
    check(/doble de prueba/.test(await a.locator('[data-testid="pos-connections"]').innerText()), 'the connection is shown as a test double on screen')
    check(cb >= 1 && (await sqCalls((c) => c.path === '/oauth2/token/status')).length >= 1, 'the callback read the permissions really granted (token/status)')
  }
  const INT = (await integ()).id

  // ================================================================ 4 · locations and catalog from lists
  {
    await open(a, '/pos/integrations')
    const lf = a.getByTestId('square-map-location')
    const opts = await lf.locator('select[name="external_location"] option').allInnerTexts()
    check(opts.some((o) => /San Juan \(DOBLE\) \(LOC-SJ\)/.test(o)) && opts.some((o) => /Ponce \(DOBLE\)/.test(o)), 'mapping: the Square locations come as a list (no typed id)', opts.join(' | '))
    await lf.locator('select[name="external_location"]').selectOption('LOC-SJ'); await lf.locator('select[name="branch_id"]').selectOption(SJ)
    let body = await submitIn(a, lf.getByRole('button', { name: 'Asignar sucursal' }))
    await a.getByTestId('square-map-location').locator('select[name="external_location"]').selectOption('LOC-PO'); await a.getByTestId('square-map-location').locator('select[name="branch_id"]').selectOption(PO)
    body = await submitIn(a, a.getByTestId('square-map-location').getByRole('button', { name: 'Asignar sucursal' }))
    const maps = await db(`pos_location_maps?integration_id=eq.${INT}&select=external_location_id,branch_id&order=external_location_id`)
    check(/Asignación guardada/.test(body) && maps.length === 2 && maps.find((m) => m.external_location_id === 'LOC-SJ')?.branch_id === SJ, 'mapping: both Square locations mapped to branches from the list')

    const row = (v) => a.locator(`[data-testid="square-product-row"][data-variation="${v}"]`)
    check(await a.getByTestId('square-products').isVisible() && await row('V-CAF-REG').count() === 1 && await row('V-TE-CAJA').count() === 1 && await row('V-GAL').count() === 1
      && !(await a.getByTestId('square-products').innerText()).includes('Descontinuado'), 'mapping: the Square catalog is listed (3 variations over 2 pages; deleted items left out)')
    check(await row('V-CAF-REG').locator('select').inputValue() === `${CAF}|` && await row('V-TE-CAJA').locator('select').inputValue() === `${TE}|` && await row('V-GAL').locator('select').inputValue() === '',
      'mapping: suggested by SKU (coffee) and by barcode / UPC (tea); no guess for the cookies')
    await submitIn(a, row('V-CAF-REG').getByRole('button', { name: 'Asignar' }))
    await submitIn(a, row('V-TE-CAJA').getByRole('button', { name: 'Asignar' }))
    await row('V-GAL').locator('select').selectOption(`${GAL}|`)
    body = await submitIn(a, row('V-GAL').getByRole('button', { name: 'Asignar' }))
    const im = await db(`pos_item_maps?integration_id=eq.${INT}&select=external_ref,item_id`)
    check(im.length === 3 && im.find((m) => m.external_ref === 'V-CAF-REG')?.item_id === CAF && im.find((m) => m.external_ref === 'V-GAL')?.item_id === GAL, 'mapping: three products mapped from the lists', JSON.stringify(im))
    check(/3\/3 asignados/.test(await a.getByTestId('square-products').innerText()), 'the screen shows 3/3 mapped')
    check((await sqCalls((c) => c.method !== 'GET' && c.path.startsWith('/v2/') && c.path !== '/v2/orders/search')).length === 0, 'nothing was written to Square (reads only)')
  }

  // ================================================================ signed sale webhook
  const o1 = await putOrder(ORDER('ORD-1', [L('L1', 'V-CAF-REG', 'Café molido', 2, 1000, 230), L('L2', 'V-TE-CAJA', 'Té', 1, 500)]))
  {
    const w = await orderHook(o1)
    const s = await sale('ORD-1'), e = await event(w.event_id)
    check(w.status === 200 && e?.status === 'applied' && s?.total_cents === 2730 && s.status === 'completed', 'webhook: a signed Square sale is imported (2,730)', `${w.status} ${JSON.stringify(e)} ${JSON.stringify(s)}`)
    check(await onHand(SJ, CAF) === 8, 'webhook: stock of the mapped coffee leaves San Juan (10 → 8)')
    const again = await dbl('webhook', { type: 'order.updated', event_id: w.event_id, object: { type: 'order', id: 'ORD-1', payload: { order_updated: { order_id: 'ORD-1', version: o1.version } } } })
    check(again.status === 200 && await count('pos_sales', `company_id=eq.${CO}&external_id=eq.ORD-1`) === 1 && await onHand(SJ, CAF) === 8, 'webhook: a redelivery of the same event changes nothing')
    const bad = await fetch(`${BASE}/api/pos/webhooks/square`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-square-hmacsha256-signature': 'AAAA' }, body: JSON.stringify({ merchant_id: MERCHANT, type: 'order.updated', event_id: 'forged-1', data: { id: 'ORD-1' } }) })
    check(bad.status === 401 && !(await event('forged-1')), 'webhook: a bad signature is refused and nothing is recorded')
  }

  // ================================================================ 1 · open orders do not loop
  {
    const o = await putOrder(ORDER('ORD-OPEN', [L('L1', 'V-GAL', 'Galletas', 1, 300)], { state: 'OPEN' }))
    const w = await orderHook(o)
    let e = await event(w.event_id)
    check(e?.status === 'ignored' && e.last_error === 'state' && !(await sale('ORD-OPEN')), 'open order: its event is closed as ignored (not left received forever)', JSON.stringify(e))
    await backdate(e.id)
    const r = await json(await recover())
    e = await event(w.event_id)
    check(r?.ok && e.status === 'ignored' && e.attempts === 1, 'open order: the recovery job does not pick it up again (no endless retries)', JSON.stringify(r))
    // the same order completed later is imported normally
    const done = await putOrder({ ...o, state: 'COMPLETED', tenders: ORDER('ORD-OPEN', o.line_items).tenders })
    await orderHook(done)
    check((await sale('ORD-OPEN'))?.status === 'completed', 'open order: once completed in Square, its next event imports it')
  }

  // ================================================================ 2 · refunds: itemized, by amount, before the sale, unsplittable
  {
    await putOrder({ id: 'RET-1', location_id: 'LOC-SJ', state: 'COMPLETED', returns: [{ source_order_id: 'ORD-1', return_line_items: [{ uid: 'RL1', source_line_item_uid: 'L1', quantity: '1' }] }],
      refunds: [{ id: 'RF-1', amount_money: { amount: 1115, currency: 'USD' }, reason: 'Dañado' }], tenders: [{ id: 'T-RET-1', type: 'CARD' }], total_money: { amount: 1115, currency: 'USD' } })
    await dbl('refund', { refund: { id: 'RF-1', order_id: 'RET-1', payment_id: 'PAY-ORD-1', status: 'COMPLETED', amount_money: { amount: 1115, currency: 'USD' } } })
    const w = await refundHook('RF-1', 'RET-1')
    const rf = await refunds('RF-1')
    check((await event(w.event_id))?.status === 'applied' && rf.length === 1 && rf[0].amount_cents === 1115 && rf[0].restock === true, 'itemized return: one coffee refunded (11.15, restocked)', JSON.stringify(rf))
    check(await onHand(SJ, CAF) === 9 && (await sale('ORD-1')).status === 'partially_refunded', 'itemized return: stock back (8 → 9); the sale is partly refunded')
    // Square also sends order.updated for the return order itself: same refund id → not applied twice
    await orderHook(await putOrder({ id: 'RET-1', location_id: 'LOC-SJ', state: 'COMPLETED', returns: [{ source_order_id: 'ORD-1', return_line_items: [{ uid: 'RL1', source_line_item_uid: 'L1', quantity: '1' }] }],
      refunds: [{ id: 'RF-1', amount_money: { amount: 1115, currency: 'USD' }, reason: 'Dañado' }], tenders: [{ id: 'T-RET-1', type: 'CARD' }], total_money: { amount: 1115, currency: 'USD' } }))
    check((await refunds('RF-1')).length === 1 && await onHand(SJ, CAF) === 9, 'the return order event for the same refund does not refund it twice (same refund id)')

    await orderHook(await putOrder(ORDER('ORD-2', [L('L1', 'V-GAL', 'Galletas', 3, 300)])))
    await dbl('refund', { refund: { id: 'RF-2', order_id: 'ORD-2', payment_id: 'PAY-ORD-2', status: 'COMPLETED', amount_money: { amount: 450, currency: 'USD' }, reason: 'Descuento posterior' } })
    const w2 = await refundHook('RF-2', 'ORD-2')
    const rf2 = await refunds('RF-2')
    check((await event(w2.event_id))?.status === 'applied' && rf2.length === 1 && rf2[0].amount_cents === 450 && rf2[0].restock === false && (await sale('ORD-2')).refunded_cents === 450,
      'amount refund (no return lines): exactly 4.50 refunded, no restock', JSON.stringify(rf2))

    await putOrder(ORDER('ORD-3', [L('L1', 'V-TE-CAJA', 'Té', 2, 500)]))   // its webhook never arrives
    await dbl('refund', { refund: { id: 'RF-3', order_id: 'ORD-3', payment_id: 'PAY-ORD-3', status: 'COMPLETED', amount_money: { amount: 250, currency: 'USD' } } })
    const w3 = await refundHook('RF-3', 'ORD-3')
    check((await sale('ORD-3'))?.refunded_cents === 250 && (await refunds('RF-3')).length === 1 && (await event(w3.event_id))?.status === 'applied',
      'amount refund of a sale not imported yet: the sale is created AND the refund applied (not dropped with the creation)')

    await orderHook(await putOrder(ORDER('ORD-4', [L('L1', 'V-GAL', 'Galletas mayoreo', 1, 1000000)])))
    await dbl('refund', { refund: { id: 'RF-4', order_id: 'ORD-4', payment_id: 'PAY-ORD-4', status: 'COMPLETED', amount_money: { amount: 1, currency: 'USD' } } })
    const w4 = await refundHook('RF-4', 'ORD-4')
    const e4 = await event(w4.event_id)
    check(e4?.status === 'needs_review' && e4.last_error === 'POS_LINES_INVALID' && (await refunds('RF-4')).length === 0, 'an amount that cannot be split exactly goes to review (not applied wrong, not lost)', JSON.stringify(e4))
    await open(a, '/pos/integrations')
    check(/no se puede repartir exactamente/.test(await a.getByTestId('pos-review-queue').innerText()), 'the review queue explains it in plain words')

    await dbl('refund', { refund: { id: 'RF-5', order_id: 'ORD-2', status: 'PENDING', amount_money: { amount: 100, currency: 'USD' } } })
    await refundHook('RF-5', 'ORD-2')
    check((await refunds('RF-5')).length === 0, 'a refund still PENDING in Square is not applied yet')
    await dbl('refund', { refund: { id: 'RF-5', order_id: 'ORD-2', status: 'COMPLETED', amount_money: { amount: 100, currency: 'USD' } } })
    await refundHook('RF-5', 'ORD-2', 'refund.updated')
    check((await refunds('RF-5'))[0]?.amount_cents === 100 && (await sale('ORD-2')).refunded_cents === 550, '…and its refund.updated (COMPLETED) applies it once')
  }

  // ================================================================ void
  {
    const o = await putOrder(ORDER('ORD-5', [L('L1', 'V-TE-CAJA', 'Té', 1, 500)]))
    await orderHook(o)
    const c = await putOrder({ ...o, state: 'CANCELED' })
    await orderHook(c)
    check((await sale('ORD-5'))?.status === 'voided', 'void: a sale canceled in Square (newer version) is voided here')
  }

  // ================================================================ 5 · expired token renewed; recovery; missed webhook (polling)
  {
    await dbl('expire_access')
    const w = await orderHook(await putOrder(ORDER('ORD-6', [L('L1', 'V-GAL', 'Galletas', 1, 300)])))
    check((await sale('ORD-6'))?.status === 'completed' && (await sqCalls((c) => c.grant === 'refresh_token')).length >= 1 && (await integ()).status === 'active' && (await event(w.event_id)).status === 'applied',
      'expired access token: renewed with the refresh token and the sale imported')

    await dbl('fail', { prefix: '/v2/orders/ORD-7', status: 500, times: 1 })
    const w7 = await orderHook(await putOrder(ORDER('ORD-7', [L('L1', 'V-GAL', 'Galletas', 2, 300)])))
    let e7 = await event(w7.event_id)
    check(e7?.status === 'received' && !(await sale('ORD-7')), 'Square down while fetching: the event waits (received), nothing guessed')
    check((await recover('Bearer wrong-secret-of-the-same-length-000000')).status === 401 && (await recover('')).status === 401, 'recovery job: refused without the cron secret')
    await backdate(e7.id)
    let r = await json(await recover())
    e7 = await event(w7.event_id)
    check(r?.ok && e7.status === 'applied' && (await sale('ORD-7'))?.total_cents === 600, 'recovery job: the waiting event is fetched again and applied', JSON.stringify(r))
    await putOrder(ORDER('ORD-8', [L('L1', 'V-TE-CAJA', 'Té', 1, 500)], { loc: 'LOC-PO' }))   // its webhook is lost
    r = await json(await recover())
    const s8 = await sale('ORD-8')
    check(r?.ok && r.polled >= 1 && s8?.total_cents === 500, 'recovery job: a sale whose webhook was lost is found by polling (Ponce)', JSON.stringify(r))
    check((await db(`pos_sales?company_id=eq.${CO}&external_id=eq.ORD-8&select=branch_id`))[0]?.branch_id === PO, 'the Ponce location lands in the Ponce branch')
  }

  // ================================================================ 3 · payouts → settlements → bank
  {
    await dbl('payout', { payout: { id: 'PO-1', location_id: 'LOC-SJ', status: 'PAID', arrival_date: today, amount_money: { amount: 3070, currency: 'USD' } }, entries: [
      { id: 'E1', type: 'CHARGE', gross_amount_money: { amount: 2730 }, fee_amount_money: { amount: -80 }, net_amount_money: { amount: 2650 }, type_charge_details: { payment_id: 'PAY-ORD-1' } },
      { id: 'E2', type: 'CHARGE', gross_amount_money: { amount: 900 }, fee_amount_money: { amount: -30 }, net_amount_money: { amount: 870 }, type_charge_details: { payment_id: 'PAY-ORD-2' } },
      { id: 'E3', type: 'REFUND', gross_amount_money: { amount: -450 }, fee_amount_money: { amount: 0 }, net_amount_money: { amount: -450 } }] })
    await dbl('payout', { payout: { id: 'PO-2', location_id: 'LOC-SJ', status: 'SENT', arrival_date: today, amount_money: { amount: 970, currency: 'USD' } }, entries: [
      { id: 'E4', type: 'CHARGE', gross_amount_money: { amount: 1000 }, fee_amount_money: { amount: -30 }, type_charge_details: { payment_id: 'PAY-ORD-3' } }] })
    await open(a, '/pos/integrations')
    let body = await submitIn(a, a.getByTestId('square-sync-now'))
    const st = await db(`pos_settlements?company_id=eq.${CO}&select=id,provider_payout_id,gross_cents,fees_cents,net_cents,status,bank_line_id&order=provider_payout_id`)
    check(/Sincronizado con Square/.test(body) && st.length === 2 && st[0].provider_payout_id === 'PO-1' && st[0].gross_cents === 3180 && st[0].fees_cents === 110 && st[0].net_cents === 3070 && st[0].status === 'paid'
      && st[1].status === 'in_transit', 'payouts: both payouts recorded as settlements (gross 31.80 − fees 1.10 = net 30.70; the second in transit)', `${body.slice(0, 200)} ${JSON.stringify(st)}`)
    const pays = await db(`pos_payments?company_id=eq.${CO}&provider_payment_id=in.(PAY-ORD-1,PAY-ORD-2,PAY-ORD-3)&select=provider_payment_id,settlement_id`)
    check(pays.length === 3 && pays.every((p) => p.settlement_id), 'payouts: the payments of the three sales are linked to their settlement')
    body = await submitIn(a, a.getByTestId('square-sync-now'))
    check(await count('pos_settlements', `company_id=eq.${CO}`) === 2, 'payouts: syncing again duplicates nothing')

    // the deposit reaches the bank: reconcile it from the screen
    const A1010 = (await db(`ledger_accounts?company_id=eq.${CO}&code=eq.1010&select=id`))[0]?.id
    const BANK = (await json(await admin('/bank_accounts', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'Banco Square E2E', ledger_account_id: A1010 }) })))?.[0]?.id
    const imp = await rpc('admin@e2e.local', 'bank_import', { account: BANK, file_name: 'square.csv', file_sha256: createHash('sha256').update(`square-${Date.now()}`).digest('hex'), mapping: {},
      rows: [{ date: today, description: 'SQUARE INC DEPOSITO PO-1', amount_cents: '3070' }], allow_identical: false })
    check(!!BANK && imp.status < 300, 'setup: a bank account with the 30.70 deposit line', `${imp.status} ${await imp.text()}`)
    await open(a, '/pos/integrations')
    const sf = a.getByTestId('pos-settlements').locator('form').filter({ has: a.locator('input[name="settlement_id"]') }).first()
    body = await submitIn(a, sf.getByRole('button', { name: 'Conciliar' }))
    const po1 = (await db(`pos_settlements?company_id=eq.${CO}&provider_payout_id=eq.PO-1&select=bank_line_id,ledger_entry_id,status`))[0]
    check(/conciliada con el banco/i.test(body) && po1?.bank_line_id && po1.ledger_entry_id, 'reconciliation: the settlement is matched to the bank line and posted (bank net + fees = POS funds gross)', JSON.stringify(po1))
  }

  // ================================================================ 5 · reconnect state (D-SQ2): temporary failures never ask to reconnect
  // E2E_PROPOSAL_0055=1: the local proposal supabase/proposals/0055_pos_reconnect_state.sql is applied to this
  // throw-away database (signed pos_integration_reconnect_required); without it the server uses the previous mechanism.
  const P0055 = process.env.E2E_PROPOSAL_0055 === '1'
  {
    await dbl('expire_access'); await dbl('fail', { prefix: '/oauth2/token', status: 503, times: 1 })
    const w = await orderHook(await putOrder(ORDER('ORD-11', [L('L1', 'V-GAL', 'Galletas', 1, 300)])))
    let e = await event(w.event_id)
    check((await integ()).status === 'active' && e.status !== 'applied' && !(await sale('ORD-11')), 'temporary failure (Square 503 while renewing): the integration is NOT marked to reconnect; the event waits', `${(await integ()).status} ${e?.status}`)
    await dbl('fail', { prefix: '/oauth2/token', status: 429, times: 1 }); await backdate(e.id); await recover()
    check((await integ()).status === 'active' && (await integ()).error_code === null, 'rate limited (429) while renewing: still not marked to reconnect')
    await backdate(e.id); await recover()
    e = await event(w.event_id)
    // the same recovery run may already have brought the sale by polling (renewed token): then the event closes as a duplicate
    check(['applied', 'duplicate'].includes(e.status) && (await sale('ORD-11'))?.total_cents === 300 && await count('pos_sales', `company_id=eq.${CO}&external_id=eq.ORD-11`) === 1
      && (await integ()).status === 'active', 'once Square answers, the renewal succeeds and the waiting sale is recorded exactly once', e?.status)
  }

  // ================================================================ 5 · refresh rejected → login_required → reconnect
  {
    await dbl('expire_access'); await dbl('reject_refresh')
    const w = await orderHook(await putOrder(ORDER('ORD-9', [L('L1', 'V-GAL', 'Galletas', 1, 300)])))
    const it = await integ()
    let e = await event(w.event_id)
    check(it.status === 'login_required' && e.status === 'received' && !(await sale('ORD-9')), 'refresh rejected: the integration asks to reconnect (login_required); the event waits', `${it.status} ${e.status}`)
    const marks = await db(`pos_events?entity_id=eq.${it.id}&action=eq.reconnect_required&select=details`)
    const fakeRuns = await db(`pos_sync_runs?integration_id=eq.${it.id}&error_code=eq.login_required&select=id`)
    check(P0055 ? it.error_code === 'refresh_rejected' && marks.length === 1 && marks[0].details?.reason === 'refresh_rejected' && marks[0].details?.previous_status === 'active' && fakeRuns.length === 0
      : it.error_code === 'login_required' && marks.length === 0 && fakeRuns.length >= 1,
      P0055 ? 'with 0055: marked through the signed function — reason refresh_rejected, one history entry, no fake sync run' : 'without 0055: marked through the previous mechanism (a failed sync run login_required)', `${it.error_code} ${marks.length} ${fakeRuns.length}`)
    await open(a, '/pos/integrations')
    const box = a.getByTestId('square-reconnect')
    check(await box.isVisible() && /Square necesita reconexión/.test(await box.innerText()) && /rechazó la renovación del acceso/.test(await a.getByTestId('square-reconnect-reason').innerText())
      && (await a.getByTestId('square-reconnect-button').innerText()).trim() === 'Reconectar Square' && !(await a.getByTestId('square-sync-now').count()), 'the screen says Square needs to be reconnected, why, and offers «Reconectar Square»')
    const calls = (await dbl('state')).log.length
    await backdate(e.id); await recover()
    check((await event(w.event_id)).status === 'received' && (await dbl('state')).log.filter((c) => c.path.startsWith('/v2/')).length === (await dbl('state')).log.slice(0, calls).filter((c) => c.path.startsWith('/v2/')).length,
      'while reconnection is pending, the recovery job does not call Square for it')
    await a.getByTestId('square-reconnect-button').click(); await a.waitForURL(/done=|error=/, { timeout: 20000 }); await a.waitForLoadState('networkidle')
    const back = await integ()
    check(params(a).done === 'square_reconnected' && /Square reconectado/.test(await a.locator('body').innerText()) && back.status === 'active' && back.error_code === null && back.id === it.id
      && await count('pos_integrations', `company_id=eq.${CO}&provider=eq.square`) === 1, 'reconnect: «Square reconectado», the same integration is active again (no second one, reason cleared)', `${params(a).done} ${back.status}`)
    check(!(await a.getByTestId('square-reconnect').count()) && await a.getByTestId('square-sync-now').isVisible(), 'after reconnecting the notice is gone and syncing is offered again')
    await backdate(e.id); await recover()
    e = await event(w.event_id)
    check(e.status === 'applied' && (await sale('ORD-9'))?.total_cents === 300, 'after reconnecting, the waiting event is applied')
  }

  // ================================================================ isolation between companies and roles
  {
    const { page: o } = await session('other@e2e.local')
    check((await json(await api('other@e2e.local', `/rest/v1/pos_integrations?id=eq.${INT}&select=id`)))?.length === 0 && (await json(await api('other@e2e.local', `/rest/v1/pos_sales?company_id=eq.${CO}&select=id`)))?.length === 0
      && (await json(await api('other@e2e.local', `/rest/v1/pos_settlements?company_id=eq.${CO}&select=id`)))?.length === 0, 'isolation: another company reads none of our integration, sales or settlements')
    check((await rpc('other@e2e.local', 'pos_location_map', { integration: INT, external_location: 'LOC-SJ', branch: null })).status >= 400
      && (await rpc('other@e2e.local', 'pos_integration_disconnect', { integration: INT })).status >= 400 && (await integ()).status === 'active', 'isolation: another company cannot change or disconnect our integration')
    check((await json(await api('member@e2e.local', `/rest/v1/pos_integrations?select=id`)))?.length === 0 && (await rpc('member@e2e.local', 'pos_item_map', { integration: INT, p_external_ref: 'V-GAL', item: null, variant: null })).status >= 400,
      'roles: a member without pos.manage neither reads nor maps')
    await open(o, '/pos/integrations')
    if (await o.getByRole('link', { name: 'Conectar Square' }).count()) {
      await o.getByRole('link', { name: 'Conectar Square' }).click(); await o.waitForURL(/done=|error=/, { timeout: 20000 }); await o.waitForLoadState('networkidle')
      check(params(o).error === 'pos_integration_taken' && await count('pos_integrations', `provider=eq.square&status=neq.disconnected`) === 1, 'isolation: the same Square merchant cannot be connected to a second company')
    } else check(false, 'the other company owner should see the connect button')
    const foreign = await dbl('webhook', { type: 'order.updated', object: { type: 'order', id: 'ORD-X', merchant: 'MLR-UNKNOWN', payload: { order_updated: { order_id: 'ORD-X' } } } })
    const fe = await event(foreign.event_id)
    check(foreign.status === 200 && fe?.status === 'ignored' && fe.company_id === null, 'a webhook of a merchant connected to no company is recorded as ignored, in no company')
  }

  // ================================================================ 5 · disconnect with revocation
  {
    await dbl('fail_revoke', { on: true })
    await open(a, '/pos/integrations')
    let body = await submitIn(a, a.getByTestId('pos-disconnect'))
    check(params(a).error === 'pos_revoke_failed' && (await integ()).status === 'active' && await a.getByTestId('pos-disconnect-force').isVisible() && /no confirmó la revocación/.test(body),
      'disconnect: if Square does not confirm the revocation nothing changes and the screen explains the options')
    await dbl('fail_revoke', { on: false })
    body = await submitIn(a, a.getByTestId('pos-disconnect'))
    const st = await dbl('state')
    check(params(a).done === 'disconnected_revoked' && (await integ()).status === 'disconnected' && st.access.every((t) => t.revoked) && st.refresh.every((t) => t.revoked),
      'disconnect: access revoked at Square (every token of the merchant), then the connection is closed here', a.url())
    const after = await orderHook(await putOrder(ORDER('ORD-10', [L('L1', 'V-GAL', 'Galletas', 1, 300)])))
    check((await event(after.event_id))?.status === 'ignored' && !(await sale('ORD-10')) && await count('pos_sales', `company_id=eq.${CO}&external_id=eq.ORD-1`) === 1,
      'after disconnecting: new events are ignored; the history (sales, refunds, settlements) is kept')
  }

  // ---------------------------------------------------------------- phone layout
  {
    const ctx = await browser.newContext({ ...devices['iPhone 13'] })
    const p = await ctx.newPage()
    await p.goto(`${BASE}/login`); await p.fill('input[name="email"]', 'admin@e2e.local'); await p.fill('input[name="password"]', PASSWORD)
    await Promise.all([p.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), p.click('form button[type="submit"]')])
    await p.goto(`${BASE}/pos/integrations`, { waitUntil: 'networkidle' })
    check(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'iPhone: the integrations page has no horizontal scroll')
    await ctx.close()
  }
  check(consoleErrors.length === 0, 'no console errors and no HTTP 5xx', consoleErrors.slice(0, 5).join(' | '))
} catch (e) {
  failed++; console.log(`FAIL: unexpected error — ${e.stack ?? e}`)
  if (stack) console.log(stack.logs.next.slice(-3000))
} finally {
  await browser.close().catch(() => {})
  if (stack) await stack.stop()
  if (sq) await sq.close()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
