#!/usr/bin/env node
/**
 * S7 Inventory in the browser — LOCAL stack only (no external service). Drives the real code path:
 * server actions, 0043 functions, RLS, branch scope, the scanner field (a USB / Bluetooth scanner in
 * keyboard mode types the code and presses Enter, exactly what the test does), approvals, purchase
 * orders with partial receipts by scanning, transfers in transit, counts by scanning, replenishment,
 * reports, the catalog panel, English, iPhone and iPad layouts.
 *
 *   npm run build && PSQL=… bash e2e/local-stack/db.sh
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 node e2e/inventory.auth.e2e.mjs
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { writeBarcodeY4m } from './local-stack/barcode-y4m.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium, devices } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3560)
const CO = 'e2000000-0000-4000-8000-000000000001'
const VENDOR = 'e5000000-0000-4000-8000-000000000001'
const EAN = '4006381333931'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
// a SIMULATED camera (Chromium's fake capture device) that shows the EAN-13 of the screw: the page's real
// camera path runs (getUserMedia → decoder → lookup); a real phone / webcam is still a manual check
const camDir = mkdtempSync(join(tmpdir(), 'ba-cam-'))
const camBrowser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
  `--use-file-for-fake-video-capture=${writeBarcodeY4m(join(camDir, 'ean13.y4m'), EAN)}`] })
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_fin' })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }

  async function session(email, opts = {}, locale = null, b = browser) {
    const ctx = await b.newContext({ ...opts })
    if (locale) await ctx.addCookies([{ name: 'ba_locale', value: locale, url: BASE }])
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    return { ctx, page }
  }
  async function open(page, path) { const r = await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' }); last = page.url().replace(BASE, ''); return { status: r?.status() ?? 0, body: await page.locator('body').innerText() } }
  const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
  const submitIn = async (page, locator) => {
    const before = page.url()
    await Promise.all([page.waitForURL((u) => u.href !== before && (u.searchParams.has('done') || u.searchParams.has('error')), { timeout: 30000 }).catch(() => {}), locator.click()])
    await page.waitForLoadState('networkidle'); last = page.url().replace(BASE, ''); return page.locator('body').innerText()
  }
  /** what a keyboard-mode scanner does: type the code into the focused field and press Enter */
  async function scan(page, code, scope = page) { const f = scope.getByTestId('scan-field').first(); await f.fill(code); await f.press('Enter'); await page.waitForTimeout(700) }
  /** the bell in the app shell: its panel text and links */
  const bell = async (page) => {
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' }); last = 'bell'
    await page.getByRole('button', { name: /Notificaciones|Notifications/ }).first().click()
    const panel = page.getByRole('dialog', { name: /Notificaciones|Notifications/ })
    await panel.waitFor({ timeout: 5000 })
    return { text: await panel.innerText(), links: await panel.locator('a').evaluateAll((as) => as.map((x) => ({ href: x.getAttribute('href'), text: x.textContent ?? '' }))) }
  }
  const lowLines = (b) => b.links.filter((l) => /punto de reposición|reorder point/.test(l.text))
  const replRow = async (email, branch, item) => ((await json(await rpc(email, 'inventory_replenishment_data', { target: CO, branch: null }))) ?? [])
    .find((r) => r.branch_id === branch && r.item_id === item && r.variant_key === '00000000-0000-0000-0000-000000000000')
  const onHand = async (branch, item, variant = null) => Number((await db(`inventory_stock?branch_id=eq.${branch}&item_id=eq.${item}&variant_key=eq.${variant ?? '00000000-0000-0000-0000-000000000000'}&select=on_hand`))[0]?.on_hand ?? 0)

  // ---------------------------------------------------------------- setup through the same functions the app uses
  const SJ = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'San Juan', code: 'SJU' }) })))?.[0]?.id
  const PC = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'Ponce', code: 'PCE' }) })))?.[0]?.id
  check(!!SJ && !!PC, 'setup: two branches')
  const TOR = (await json(await rpc('admin@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'TOR-14', p_name: 'Tornillo 1/4', p_description: null, p_kind: 'product', p_unit: 'unidad', p_price_cents: 25, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  const CAM = (await json(await rpc('admin@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'CAM-01', p_name: 'Camiseta', p_description: null, p_kind: 'product', p_unit: 'unidad', p_price_cents: 1500, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  check(!!TOR && !!CAM, 'setup: two tracked products in the catalog')
  check((await rpc('admin@e2e.local', 'catalog_barcode_add', { item: TOR, variant: null, p_code: EAN, p_symbology: 'ean13', p_primary: true })).status < 300, 'setup: an EAN-13 barcode for the screw')

  // ---------------------------------------------------------------- catalog panel: variants, codes, cost (admin)
  const { ctx: actx, page: a } = await session('admin@e2e.local')
  {
    await open(a, `/catalog/${CAM}`)
    const vf = a.getByTestId('variant-form')
    await vf.locator('input[name="sku"]').fill('CAM-01-R-M'); await vf.locator('input[name="size"]').fill('M'); await vf.locator('input[name="color"]').fill('Rojo')
    let body = await submitIn(a, vf.getByRole('button', { name: 'Añadir variante' }))
    check(/Variantes actualizadas/.test(body) && /Rojo \/ M|M \/ Rojo/.test(await a.getByTestId('variants').innerText()), 'catalog: a variant (size / color) with its own SKU')
    const bf = a.getByTestId('barcode-form')
    await bf.locator('input[name="code"]').fill(EAN); body = await submitIn(a, bf.getByRole('button', { name: 'Añadir código' }))
    check(/ya identifica otro producto/.test(body), 'catalog: a code already used by another product is refused')
    await bf.locator('input[name="code"]').fill('4006381333932'); body = await submitIn(a, bf.getByRole('button', { name: 'Añadir código' }))
    check(/dígito de control/.test(body), 'catalog: a wrong check digit is refused')
    await bf.locator('input[name="code"]').fill('96385074'); await bf.locator('select[name="symbology"]').selectOption('ean8')
    await bf.locator('select[name="variant_id"]').selectOption({ label: /Rojo|M/ }).catch(async () => { const opts = await bf.locator('select[name="variant_id"] option').all(); await bf.locator('select[name="variant_id"]').selectOption(await opts[1].getAttribute('value')) })
    body = await submitIn(a, bf.getByRole('button', { name: 'Añadir código' }))
    check(/Código añadido/.test(body) && /96385074/.test(await a.getByTestId('barcodes').innerText()), 'catalog: an EAN-8 for the variant')
    await open(a, `/catalog/${TOR}`)
    await a.locator('input[name="cost"]').first().fill('5.00'); body = await submitIn(a, a.getByRole('button', { name: 'Guardar costo' }))
    check(/Costo guardado/.test(body), 'catalog: acquisition cost with history')
  }
  const VAR = (await db(`catalog_variants?item_id=eq.${CAM}&select=id`))[0]?.id

  // ---------------------------------------------------------------- scanner (member)
  const { ctx: mctx, page: m } = await session('member@e2e.local')
  {
    const r = await open(m, '/inventory/scan')
    check(r.status === 200 && await m.getByTestId('scan-field').isVisible(), 'a member opens the scanner')
    await scan(m, EAN)
    check(await m.getByTestId('scan-result').getAttribute('data-found') === 'yes' && /Tornillo/.test(await m.getByTestId('scan-result').innerText()), 'a scanned barcode finds the product at once')
    await scan(m, '96385074')
    check(/Camiseta/.test(await m.getByTestId('scan-result').innerText()), 'a variant barcode finds the variant')
    await scan(m, '0000000000017')
    check(await m.getByTestId('scan-result').getAttribute('data-found') === 'no' && /Código desconocido/.test(await m.getByTestId('scan-result').innerText()), 'an unknown code is reported as unknown')
  }

  // ---------------------------------------------------------------- scanner burst outside the field (HID keyboard mode)
  {
    await open(m, '/inventory/scan')
    await m.getByTestId('scan-field').blur(); await m.locator('h1').first().click()
    await m.keyboard.type(EAN, { delay: 5 }); await m.keyboard.press('Enter'); await m.waitForTimeout(900)
    check(await m.getByTestId('scan-result').getAttribute('data-found') === 'yes' && /Tornillo/.test(await m.getByTestId('scan-result').innerText()),
      'a scanner burst typed while the focus is outside the field is recognised (HID mode)')
    await m.keyboard.type('4006381333931', { delay: 120 }); await m.keyboard.press('Enter'); await m.waitForTimeout(600)
    check(await m.locator('section[aria-label] li').count() === 0, 'slow typing outside the field is not taken for a scan (no second lookup)')
  }

  // ---------------------------------------------------------------- camera (SIMULATED device: Chromium fake capture with an EAN-13)
  {
    const { ctx: cctx, page: c } = await session('member@e2e.local', { permissions: ['camera'] }, null, camBrowser)
    await open(c, '/inventory/scan')
    await c.getByTestId('scan-camera').click()
    await c.getByTestId('scan-result').waitFor({ timeout: 20000 }).catch(() => {})
    const res = c.getByTestId('scan-result')
    check(await res.count() === 1 && await res.getAttribute('data-found') === 'yes' && /Tornillo/.test(await res.innerText()),
      'camera (simulated device): the barcode in front of the camera finds the product')
    const live = await c.evaluate(() => { const v = document.querySelector('video'); const s = v?.srcObject; return !!s && s.getVideoTracks().some((t) => t.readyState === 'live') })
    await c.waitForTimeout(2500)
    check(await c.locator('section[aria-label] li').count() === 0, 'camera: the label kept in view is not counted again and again (duplicate guard)')
    await c.getByRole('button', { name: 'Detener cámara' }).click().catch(() => {})
    await c.waitForTimeout(400)
    const stopped = await c.evaluate(() => { const v = document.querySelector('video'); return !v?.srcObject || v.srcObject.getVideoTracks().every((t) => t.readyState === 'ended') })
    check(live && stopped && await c.getByTestId('scan-camera').isVisible(), 'camera: the stream is live while scanning and released when stopped')
    await cctx.close()
    // no camera permission granted (plain browser, no fake device): the page says why and the field keeps working
    const { ctx: dctx, page: d } = await session('member@e2e.local')
    await open(d, '/inventory/scan')
    await d.getByTestId('scan-camera').click(); await d.waitForTimeout(800)
    const msg = await d.locator('[role="alert"]').allInnerTexts()
    check(msg.some((t) => /Sin permiso para la cámara|La cámara no está disponible/.test(t)) && await d.getByTestId('scan-camera').isVisible(),
      'camera without permission or device: the page says so (no stuck state)', msg.join(' | '))
    await scan(d, EAN)
    check(/Tornillo/.test(await d.getByTestId('scan-result').innerText()), 'camera without permission: typing / a scanner still works')
    await dctx.close()
  }

  // ---------------------------------------------------------------- opening stock (admin, by scanning into the lines)
  {
    await open(a, '/inventory/movements/new?kind=opening')
    await a.getByTestId('movement-form').locator('select[name="branch_id"]').selectOption(SJ)
    await scan(a, EAN, a.getByTestId('movement-form'))
    check(await a.locator('select[name="line"]').first().inputValue() === `${TOR}|`, 'scanning fills the line with the product')
    await a.locator('input[name="qty"]').first().fill('20'); await a.locator('input[name="cost"]').first().fill('5.00')
    await a.locator('input[name="reason"]').fill('Inventario inicial')
    const body = await submitIn(a, a.getByTestId('movement-form').getByRole('button', { name: 'Registrar' }))
    check(/Movimiento registrado/.test(body) && await onHand(SJ, TOR) === 20, 'an approver records opening stock (20 at San Juan)')
    await open(a, '/inventory/movements/new?kind=opening')
    await a.getByTestId('movement-form').locator('select[name="branch_id"]').selectOption(SJ)
    await a.locator('select[name="line"]').first().selectOption(`${CAM}|${VAR}`)
    await a.locator('input[name="qty"]').first().fill('6'); await a.locator('input[name="reason"]').fill('Inventario inicial')
    await submitIn(a, a.getByTestId('movement-form').getByRole('button', { name: 'Registrar' }))
    check(await onHand(SJ, CAM, VAR) === 6, 'stock per variant')
  }

  // ---------------------------------------------------------------- sales, protection against negative stock, damaged goods with approval
  {
    await open(m, '/inventory/movements/new?kind=sale')
    await m.getByTestId('movement-form').locator('select[name="branch_id"]').selectOption(SJ)
    await scan(m, EAN, m.getByTestId('movement-form')); await scan(m, EAN, m.getByTestId('movement-form')); await scan(m, EAN, m.getByTestId('movement-form'))
    check(await m.locator('input[name="qty"]').first().inputValue() === '3', 'each scan adds one to the line (3 scans → 3)')
    let body = await submitIn(m, m.getByTestId('movement-form').getByRole('button', { name: 'Registrar' }))
    check(/Movimiento registrado/.test(body) && await onHand(SJ, TOR) === 17, 'a member records a sale (20 → 17)')
    await open(m, '/inventory/movements/new?kind=sale')
    await m.getByTestId('movement-form').locator('select[name="branch_id"]').selectOption(SJ)
    await m.locator('select[name="line"]').first().selectOption(`${TOR}|`); await m.locator('input[name="qty"]').first().fill('100')
    body = await submitIn(m, m.getByTestId('movement-form').getByRole('button', { name: 'Registrar' }))
    check(/No hay existencias suficientes/.test(body) && await onHand(SJ, TOR) === 17, 'a sale beyond stock is refused (never negative)')
    await open(m, '/inventory/movements/new?kind=damaged')
    await m.getByTestId('movement-form').locator('select[name="branch_id"]').selectOption(SJ)
    await m.locator('select[name="line"]').first().selectOption(`${TOR}|`); await m.locator('input[name="qty"]').first().fill('1'); await m.locator('input[name="reason"]').fill('Caja mojada')
    body = await submitIn(m, m.getByTestId('movement-form').getByRole('button', { name: 'Enviar para aprobación' }))
    check(/Solicitud enviada/.test(body) && await onHand(SJ, TOR) === 17, 'a member reports damaged goods: pending, stock unchanged')
    await open(m, '/inventory/adjustments')
    check(await m.getByRole('button', { name: 'Aprobar' }).count() === 0, 'members see no approve button')
    await open(a, '/inventory/adjustments')
    body = await submitIn(a, a.getByTestId('adjustment').filter({ hasText: 'Caja mojada' }).getByRole('button', { name: 'Aprobar' }))
    check(/Aprobado/.test(body) && await onHand(SJ, TOR) === 16, 'the admin approves: stock 16, with who decided')
    check(/Decidido por admin@e2e.local/.test(await a.getByTestId('adjustment').filter({ hasText: 'Caja mojada' }).innerText()), 'the decision keeps its author')
  }

  // ---------------------------------------------------------------- purchase order: approval, partial receipt by scanning, vendor bill
  let PO = null
  {
    await open(m, '/inventory/purchase-orders/new')
    await m.locator('select[name="vendor_id"]').selectOption(VENDOR); await m.locator('select[name="branch_id"]').selectOption(SJ)
    await m.locator('select[name="line"]').first().selectOption(`${TOR}|`); await m.locator('input[name="qty"]').first().fill('10'); await m.locator('input[name="cost"]').first().fill('5.50')
    let body = await submitIn(m, m.getByRole('button', { name: 'Guardar y enviar a aprobación' }))
    PO = m.url().match(/purchase-orders\/([0-9a-f-]{36})/)?.[1]
    check(!!PO && /Por aprobar/.test(await m.getByTestId('po-status').innerText()), 'a member drafts a purchase order and sends it for approval')
    check(await m.getByRole('button', { name: 'Aprobar y emitir' }).count() === 0, 'members cannot approve it')
    await open(a, `/inventory/purchase-orders/${PO}`)
    body = await submitIn(a, a.getByRole('button', { name: 'Aprobar y emitir' }))
    check(/Aprobada/.test(await a.getByTestId('po-status').innerText()), 'the admin approves and issues it')
    await open(m, `/inventory/purchase-orders/${PO}`)
    for (let i = 0; i < 4; i++) await scan(m, EAN)
    check((await m.locator('input[data-scan-key]').first().inputValue()) === '4', 'receiving by scanning: 4 scans → 4 arriving')
    await m.locator('input[name^="dmg_"]').first().fill('1')
    body = await submitIn(m, m.getByRole('button', { name: 'Confirmar recepción' }))
    check(/Recepción parcial registrada/.test(body) && await onHand(SJ, TOR) === 20, 'partial receipt: 4 good enter stock (16 → 20), 1 damaged recorded')
    await m.locator('input[data-scan-key]').first().fill('9')
    body = await submitIn(m, m.getByRole('button', { name: 'Confirmar recepción' }))
    check(/No se puede recibir más de lo pedido/.test(body) && await onHand(SJ, TOR) === 20, 'never more than ordered')
    await m.locator('input[data-scan-key]').first().fill('5')
    body = await submitIn(m, m.getByRole('button', { name: 'Confirmar recepción' }))
    check(/la orden está completa/.test(body) && await onHand(SJ, TOR) === 25 && /Recibida/.test(await m.getByTestId('po-status').innerText()), 'second delivery completes the order (25)')
    check(await m.getByTestId('po-receipts').locator(':scope > li').count() === 2, 'both deliveries are listed with who received them')
    const bill = await json(await rpc('admin@e2e.local', 'bill_save_draft', { target: CO, bill: null, vendor: VENDOR, invoice_number: 'F-OC1', bill_date: new Date().toISOString().slice(0, 10), due_date: null,
      description: 'Mercancía OC', notes: null, lines: [{ category_id: (await db(`expense_categories?company_id=eq.${CO}&select=id&limit=1`))[0]?.id, amount_cents: '5500', description: 'Tornillos' }], idempotency_key: 'e2e-bill-po-0001' }))
    await open(a, `/inventory/purchase-orders/${PO}`)
    if (typeof bill === 'string') await a.locator('select[name="bill_id"]').selectOption(bill)
    body = await submitIn(a, a.getByRole('button', { name: 'Vincular' }))
    check(/Factura del proveedor vinculada/.test(body) && (await db(`purchase_order_bills?po_id=eq.${PO}&select=bill_id`)).length === 1, 'the vendor bill is linked (no new expense or payment)', typeof bill === 'string' ? '' : JSON.stringify(bill))
  }

  // ---------------------------------------------------------------- transfer: in transit until received, differences with a note
  {
    await open(m, '/inventory/transfers/new')
    await m.locator('select[name="from_branch"]').selectOption(SJ); await m.locator('select[name="to_branch"]').selectOption(PC)
    await m.locator('select[name="line"]').first().selectOption(`${TOR}|`); await m.locator('input[name="qty"]').first().fill('5')
    await submitIn(m, m.getByRole('button', { name: 'Solicitar transferencia' }))
    const T = m.url().match(/transfers\/([0-9a-f-]{36})/)?.[1]
    check(!!T && /Solicitada/.test(await m.getByTestId('transfer-status').innerText()), 'a member requests a transfer San Juan → Ponce')
    await open(a, `/inventory/transfers/${T}`); await submitIn(a, a.getByRole('button', { name: 'Aprobar' }))
    await open(m, `/inventory/transfers/${T}`)
    await submitIn(m, m.getByRole('button', { name: 'Despachar' }))
    check(/En tránsito/.test(await m.getByTestId('transfer-status').innerText()) && await onHand(SJ, TOR) === 20 && await onHand(PC, TOR) === 0, 'dispatched: out of San Juan, NOT in Ponce yet')
    await open(a, `/inventory/transfers/${T}`)
    await a.locator('input[data-scan-key]').first().fill('4')
    let body = await submitIn(a, a.getByRole('button', { name: 'Confirmar recepción' }))
    check(/Hay diferencias: explica/.test(body) && await onHand(PC, TOR) === 0, 'a difference without a note is refused')
    await a.locator('input[data-scan-key]').first().fill('4'); await a.locator('input[name="note"]').fill('Faltó una unidad')
    body = await submitIn(a, a.getByRole('button', { name: 'Confirmar recepción' }))
    check(/Recepción confirmada/.test(body) && await onHand(PC, TOR) === 4 && /Faltó una unidad/.test(await a.getByTestId('transfer-difference').innerText()), 'received with the difference recorded: Ponce 4')
  }

  // ---------------------------------------------------------------- physical count by scanning; approval adjusts stock
  {
    await open(m, '/inventory/counts')
    await m.getByTestId('count-start').locator('select[name="branch_id"]').selectOption(SJ)
    await submitIn(m, m.getByTestId('count-start').getByRole('button', { name: 'Empezar conteo' }))
    const C = m.url().match(/counts\/([0-9a-f-]{36})/)?.[1]
    for (let i = 0; i < 3; i++) await scan(m, EAN)
    await m.waitForTimeout(800); await m.reload({ waitUntil: 'networkidle' })
    check(/3/.test(await m.getByTestId('count-line').filter({ hasText: 'Tornillo' }).getByTestId('counted').innerText()), 'counting by scanning: 3 scans → 3 counted')
    await submitIn(m, m.getByRole('button', { name: 'Enviar conteo' }))
    check(/−17|-17/.test(await m.getByTestId('count-line').filter({ hasText: 'Tornillo' }).getByTestId('difference').innerText()), 'submitted: difference against the records (3 − 20)')
    check(await onHand(SJ, TOR) === 20, 'nothing changes before approval')
    await open(a, `/inventory/counts/${C}`)
    const body = await submitIn(a, a.getByRole('button', { name: 'Aprobar y ajustar existencias' }))
    check(/Conteo aprobado/.test(body) && await onHand(SJ, TOR) === 3, 'approved: stock equals what was counted (3)')
  }

  // ---------------------------------------------------------------- replenishment rules → suggestion → draft purchase order
  {
    await open(a, `/inventory/items/${TOR}`)
    const f = a.getByTestId('item-rules').first()
    await f.locator('input[name="reorder_point"]').fill('10'); await f.locator('input[name="reorder_qty"]').fill('20'); await f.locator('select[name="vendor_id"]').selectOption(VENDOR); await f.locator('input[name="lead_time_days"]').fill('5')
    await submitIn(a, f.getByRole('button', { name: 'Guardar reglas' }))
    const r = await open(a, '/inventory/replenishment')
    const s = a.getByTestId('suggestion').filter({ hasText: 'Tornillo' }).first()
    check(await s.getAttribute('data-needed') === 'yes' && /Disponible \+ en tránsito/.test(await s.innerText()), 'a product below its reorder point is suggested, with the reason')
    check(/Ventas registradas|Sin ventas registradas/.test(r.body), 'the basis is explained (recorded sales or basic rules)')
    const before = (await db(`purchase_orders?company_id=eq.${CO}&source=eq.replenishment&select=id`)).length
    const body = await submitIn(a, a.getByRole('button', { name: /Crear borradores/ }))
    check(/borradores de orden de compra creados/.test(body) && (await db(`purchase_orders?company_id=eq.${CO}&source=eq.replenishment&status=eq.draft&select=id`)).length === before + 1, 'a draft purchase order per vendor (approval still required)')
  }

  // ---------------------------------------------------------------- reports, consistency, export
  {
    const r = await open(a, '/inventory/reports')
    check(/Consistencia con el registro/.test(r.body) && /OK/.test(r.body) && /Valor \(FIFO\)/.test(r.body) && /no se contabiliza/.test(r.body), 'reports: valuation (average and FIFO, not posted) and consistency OK')
    const csv = await a.request.get(`${BASE}/inventory/export`)
    const text = await csv.text()
    check(csv.status() === 200 && /Tornillo 1\/4/.test(text) && /receipt/.test(text), 'movements export as CSV')
    const mr = await open(m, '/inventory/reports')
    check(!/Valor \(FIFO\)/.test(mr.body), 'members see quantities, not costs')
  }

  // ---------------------------------------------------------------- low-stock alerts in the bell (same rule as /inventory)
  {
    // the reorder rule saved above (point 10) applies to the first branch of the form; that branch is low (few screws)
    const BN = { [SJ]: 'San Juan', [PC]: 'Ponce' }
    const LOW = (await replRow('admin@e2e.local', SJ, TOR))?.reorder_point != null ? SJ : PC
    const OTHER = LOW === SJ ? PC : SJ
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
    const one = (branch) => new RegExp(`^1 producto está por debajo de su punto de reposición: Tornillo 1/4 \\(TOR-14\\) — ${esc(BN[branch])}$`)
    let b = await bell(a)
    let low = lowLines(b)
    check(low.length === 1 && low[0].href === '/inventory/replenishment' && one(LOW).test(low[0].text.trim()),
      `bell (admin): one low-stock notice naming the product and its branch (${BN[LOW]}), linked to replenishment`, low.map((l) => l.text).join(' | '))
    const home = await open(a, '/inventory')
    check(/Tornillo 1\/4/.test(await a.getByTestId('low-stock').innerText()) && /Por reponer\s*1/.test(home.body), 'the bell and the inventory home agree (same rule)')

    // the other branch: a sale crosses its reorder point → the alert appears for that branch too
    let ot = await replRow('admin@e2e.local', OTHER, TOR)
    if (!ot || Number(ot.available) < 2) {
      await rpc('admin@e2e.local', 'inventory_move', { target: CO, branch: OTHER, location: null, p_kind: 'customer_return', lines: [{ item: TOR, qty: '5' }], reason: 'e2e', doc: null, idem: 'e2e-low-ot-ret1' })
      ot = await replRow('admin@e2e.local', OTHER, TOR)
    }
    const projected = Number(ot.available) + Number(ot.in_transit) + Number(ot.on_order)
    check((await rpc('admin@e2e.local', 'inventory_item_settings_save', { target: CO, branch: OTHER, item: TOR, variant: null, p_min: null, p_max: null, p_reorder_point: projected - 1, p_reorder_qty: 5, p_vendor: null, p_lead_days: null })).status < 300,
      `setup: ${BN[OTHER]} reorder point just under its stock (${projected - 1})`)
    b = await bell(a)
    check(lowLines(b).length === 1 && !lowLines(b)[0].text.includes(BN[OTHER]), `bell: ${BN[OTHER]} is not alerted while it is above its reorder point`)
    check((await rpc('admin@e2e.local', 'inventory_move', { target: CO, branch: OTHER, location: null, p_kind: 'sale', lines: [{ item: TOR, qty: '1' }], reason: 'e2e', doc: null, idem: 'e2e-low-ot-sale1' })).status < 300, `a sale in ${BN[OTHER]}`)
    b = await bell(a); low = lowLines(b)
    check(low.length === 1 && /^2 productos están por debajo de su punto de reposición: /.test(low[0].text.trim()) && low[0].text.includes('Tornillo 1/4 (TOR-14) — Ponce') && low[0].text.includes('Tornillo 1/4 (TOR-14) — San Juan'),
      'bell: the sale makes the other branch alert too — the same product in two branches, each named', low.map((l) => l.text).join(' | '))
    const again = await bell(a)
    check(lowLines(again).length === 1 && lowLines(again)[0].text === low[0].text, 'no duplicates: one notice, the same after reloading')

    // the member (inventory.view) sees it; the database function answers the member through the API as well
    b = await bell(m)
    check(lowLines(b).length === 1 && /^2 productos/.test(lowLines(b)[0].text.trim()), 'bell (member with inventory.view): the same alert')
    const mrows = await json(await rpc('member@e2e.local', 'inventory_replenishment_data', { target: CO, branch: null }))
    check(Array.isArray(mrows) && mrows.some((r) => r.item_id === TOR), 'API (member with inventory.view): the stock data is readable')

    // another company: neither in the bell nor through the API
    const { ctx: octx, page: o } = await session('other@e2e.local')
    b = await bell(o)
    check(lowLines(b).length === 0 && !/Tornillo/.test(b.text), 'bell (another company): none of company A’s low stock')
    const orows = await json(await rpc('other@e2e.local', 'inventory_replenishment_data', { target: CO, branch: null }))
    check(Array.isArray(orows) && orows.length === 0, 'API (another company): inventory_replenishment_data returns nothing', JSON.stringify(orows)?.slice(0, 120))
    const olev = await json(await rpc('other@e2e.local', 'inventory_levels', { target: CO, branch: null }))
    check(Array.isArray(olev) && olev.length === 0, 'API (another company): inventory_levels returns nothing')
    await octx.close()

    // a role WITHOUT inventory.view (local test data only: the member role loses it for a moment, then gets it back)
    const rp = (q, init) => admin(`/role_permissions${q}`, init)
    check((await rp('?role=eq.member&permission_key=eq.inventory.view', { method: 'DELETE' })).status < 300, 'setup: the member role without inventory.view')
    b = await bell(m)
    check(lowLines(b).length === 0 && !/Tornillo/.test(b.text), 'bell (no inventory.view): no low-stock notice')
    const nrows = await json(await rpc('member@e2e.local', 'inventory_replenishment_data', { target: CO, branch: null }))
    check(Array.isArray(nrows) && nrows.length === 0, 'API (no inventory.view): inventory_replenishment_data returns nothing', JSON.stringify(nrows)?.slice(0, 120))
    const nlev = await json(await rpc('member@e2e.local', 'inventory_levels', { target: CO, branch: null }))
    check(Array.isArray(nlev) && nlev.length === 0, 'API (no inventory.view): inventory_levels returns nothing')
    const nset = await json(await api('member@e2e.local', `/rest/v1/inventory_item_settings?company_id=eq.${CO}&select=item_id`))
    check(Array.isArray(nset) && nset.length === 0, 'API (no inventory.view): the reorder rules are not readable either')
    check((await rp('', { method: 'POST', body: JSON.stringify({ role: 'member', permission_key: 'inventory.view' }) })).status < 300, 'teardown: inventory.view back for the member role')
    b = await bell(m)
    check(lowLines(b).length === 1, 'bell: the member sees the alert again with the permission back')
  }

  // ---------------------------------------------------------------- branch scope and isolation
  {
    await admin('/branch_members', { method: 'POST', body: JSON.stringify({ company_id: CO, branch_id: SJ, user_id: 'e1000000-0000-4000-8000-000000000003' }) })
    const r = await open(m, '/inventory/stock')
    check(!/Ponce/.test(await m.getByTestId('stock-table').innerText()), 'a member assigned to San Juan does not see Ponce stock')
    const deny = await json(await rpc('member@e2e.local', 'inventory_move', { target: CO, branch: PC, location: null, p_kind: 'sale', lines: [{ item: TOR, qty: '1' }], reason: null, doc: null, idem: 'e2e-scope-0001' }))
    check(/BRANCH_FORBIDDEN/.test(JSON.stringify(deny)), 'nor move it')
    const mb = lowLines(await bell(m))
    check(mb.length === 1 && /^1 producto está por debajo de su punto de reposición: Tornillo 1\/4 \(TOR-14\) — San Juan$/.test(mb[0].text.trim()),
      'bell (member assigned to San Juan): only the San Juan alert, not Ponce', mb.map((l) => l.text).join(' | '))
    check((await json(await api('other@e2e.local', `/rest/v1/inventory_movements?company_id=eq.${CO}&select=id`)))?.length === 0, 'isolation: another company sees no movements')
    check(/FORBIDDEN/.test(JSON.stringify(await json(await rpc('other@e2e.local', 'inventory_move', { target: CO, branch: SJ, location: null, p_kind: 'sale', lines: [{ item: TOR, qty: '1' }], reason: null, doc: null, idem: 'e2e-other-0001' })))),
      'nor moves its stock')
    check((await json(await rpc('admin@e2e.local', 'inventory_verify', { target: CO })))?.length === 0, 'stock equals the ledger after everything')
    void r
  }

  // ---------------------------------------------------------------- back to normal: the alerts go away by themselves
  {
    check((await rpc('admin@e2e.local', 'inventory_move', { target: CO, branch: SJ, location: null, p_kind: 'customer_return', lines: [{ item: TOR, qty: '20' }], reason: 'e2e', doc: null, idem: 'e2e-low-sj-ret1' })).status < 300, 'San Juan restocked above its reorder point')
    let low = lowLines(await bell(a))
    check(low.length === 1 && /^1 producto está por debajo de su punto de reposición: Tornillo 1\/4 \(TOR-14\) — Ponce$/.test(low[0].text.trim()), 'bell: San Juan is gone, only Ponce remains', low.map((l) => l.text).join(' | '))
    check(lowLines(await bell(m)).length === 0, 'bell (member of San Juan): nothing left for their branch')
    check((await rpc('admin@e2e.local', 'inventory_move', { target: CO, branch: PC, location: null, p_kind: 'customer_return', lines: [{ item: TOR, qty: '20' }], reason: 'e2e', doc: null, idem: 'e2e-low-pc-ret2' })).status < 300, 'Ponce restocked above its reorder point')
    low = lowLines(await bell(a))
    check(low.length === 0, 'bell: no low-stock notice once every position is back to normal', low.map((l) => l.text).join(' | '))
    check(/Nada por debajo del punto de reposición/.test((await open(a, '/inventory')).body), 'the inventory home agrees: nothing below its reorder point')
    check((await json(await rpc('admin@e2e.local', 'inventory_verify', { target: CO })))?.length === 0, 'stock still equals the ledger')
  }
  await mctx.close(); await actx.close()

  // ---------------------------------------------------------------- English, iPhone, iPad
  {
    const { ctx, page: en } = await session('admin@e2e.local', {}, 'en')
    const r = await open(en, '/inventory')
    check(/Low stock alerts/.test(r.body) && /Latest movements/.test(r.body) && !/Últimos movimientos/.test(r.body), 'English: the inventory overview')
    await ctx.close()
    for (const [label, dev] of [['iPhone 13', devices['iPhone 13']], ['iPad Mini', devices['iPad Mini']]]) {
      const s = await session('admin@e2e.local', dev)
      for (const p of ['/inventory', '/inventory/scan', '/inventory/stock', '/inventory/movements/new?kind=sale', `/inventory/purchase-orders/${PO}`, '/inventory/transfers', '/inventory/counts', '/inventory/replenishment', `/inventory/items/${TOR}`]) {
        await open(s.page, p)
        check(await noOverflow(s.page), `${label}: ${p.replace(/[0-9a-f-]{36}/, ':id')} fits the screen`)
      }
      await open(s.page, '/inventory/scan')
      check(await s.page.getByTestId('scan-camera').isVisible(), `${label}: the camera button is offered`)
      await s.ctx.close()
    }
  }
  check(consoleErrors.length === 0, 'no console errors or server errors', consoleErrors.slice(0, 5).join(' | '))
  void count
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
  if (stack) console.log(stack.logs.next.slice(-3000))
} finally {
  await browser.close()
  await camBrowser.close().catch(() => {})
  rmSync(camDir, { recursive: true, force: true })
  await stack?.stop()
  console.log(`\nResult: ${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}
