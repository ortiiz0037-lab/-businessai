#!/usr/bin/env node
/**
 * BusinessAI Assistant, Phase 2 read tools in the browser, LOCAL stack only: the real code path (official SDK
 * with streaming, router, tool loop, permissions, RLS, verified figures) against the local Messages-API TEST
 * DOUBLE (e2e/local-stack/llm-double.mjs; scripted decisions, no external service, no cost). Per module —
 * inventory, point of sale, accounting, payroll, team, subscription — it checks that:
 *   - the owner is offered the tool and every figure of the answer is VERIFIED and equals the value the
 *     database function of the module screen returns for the same user (computed here independently);
 *   - a member without the module permission is not offered the tool and a forced call is refused;
 *   - figures hidden by permissions stay hidden (stock value without inventory approval);
 *   - another company's user sees only its own figures, and the model cannot choose a company;
 *   - nothing is written: stock, sales, shifts, payroll, ledger, members, invitations, subscriptions unchanged.
 *
 *   npm run build && PSQL=… DB=ba_e2e_reads bash e2e/local-stack/db.sh
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_reads node e2e/assistant-reads.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3600)
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null, double = null
const pr = (days) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Puerto_Rico', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * 86_400_000))
/** exact cents → the 1,234.56 form the answers render */
const fmt = (c) => { const n = BigInt(c), a = n < 0n ? -n : n; return `${n < 0n ? '-' : ''}${(a / 100n).toLocaleString('en-US')}.${(a % 100n).toString().padStart(2, '0')}` }
/** the same amount as the answer renders it in USD */
const usd = (c) => '$' + fmt(c)

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_reads',
    nextEnv: { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ke2e:${SERVER_SECRET}` } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const TABLES = ['inventory_movements', 'inventory_stock', 'pos_sales', 'pos_shifts', 'pos_cash_movements', 'payroll_runs', 'payroll_lines', 'journal_entries', 'memberships', 'invitations', 'company_subscriptions']
  const snapshot = async () => (await Promise.all(TABLES.map((t) => count(t)))).join('/')

  async function session(email, locale = null) {
    const ctx = await browser.newContext()
    if (locale) await ctx.addCookies([{ name: 'ba_locale', value: locale, url: BASE }])
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' }); last = '/dashboard'
    await page.getByTestId('assistant-fab').click(); await page.getByTestId('assistant-panel').waitFor(); await page.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
    return { ctx, page }
  }
  async function ask(page, question) {
    last = question
    const before = await page.getByTestId('assistant-answer').count()
    const input = page.locator('textarea[id^="assistant-input"]').first()
    await input.fill(question); await input.press('Enter')
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="assistant-answer"]').length > n && !document.querySelector('[data-testid="assistant-live"]'), before, { timeout: 40000 }).catch(() => {})
    return (await page.getByTestId('assistant-answer').allInnerTexts()).at(-1) ?? ''
  }
  const verification = async (page) => (await page.getByTestId('assistant-answer').last().getAttribute('data-verification')) ?? ''
  /** the tools the model was offered for the last question, and the result it got back */
  const offered = () => (double.log.at(-2)?.body?.tools ?? []).map((t) => t.name)
  const toolResult = () => {
    const msgs = double.log.at(-1)?.body?.messages ?? []
    const b = msgs.at(-1)?.content?.find?.((x) => x.type === 'tool_result')
    return b ? String(typeof b.content === 'string' ? b.content : (b.content ?? []).map((c) => c.text).join('')) : ''
  }

  // ------------------------------------------------------------ setup through the module functions (owner)
  check((await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ke2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the server key is registered in the database')
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })
  const today = pr(0)
  const SJ = (await json(await admin('/branches', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ company_id: CO, name: 'San Juan', code: 'SJU' }) })))?.[0]?.id
  const ITEM = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'TAL-7', p_name: 'Taladro azul', p_description: null, p_kind: 'product', p_unit: 'unidad',
    p_price_cents: 4000, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  check(!!SJ && !!ITEM, 'setup: a branch and a stocked product (fictitious)')
  check((await rpc('owner@e2e.local', 'inventory_adjust', { target: CO, branch: SJ, location: null, p_kind: 'opening', lines: [{ item: ITEM, qty: '10', unit_cost: '2500' }], reason: 'Inicial',
    vendor: null, doc: null, idem: 'e2e-ar-open-01' })).status < 300, 'setup: opening stock 10 at 25.00')
  // a NEGATIVE position (the company allows selling below zero): 2 at 10.00, then 5 sold → −3 (−30.00 at average cost)
  const NEG = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'BRO-2', p_name: 'Broca negra', p_description: null, p_kind: 'product', p_unit: 'unidad',
    p_price_cents: 1500, p_tax_rate: null, p_track_inventory: true, expected_version: null })))?.[0]?.id
  check((await rpc('owner@e2e.local', 'inventory_settings_save', { target: CO, p_allow_negative: true, p_method: 'average' })).status < 300
    && (await rpc('owner@e2e.local', 'inventory_adjust', { target: CO, branch: SJ, location: null, p_kind: 'opening', lines: [{ item: NEG, qty: '2', unit_cost: '1000' }], reason: 'Inicial',
      vendor: null, doc: null, idem: 'e2e-ar-open-02' })).status < 300
    && (await rpc('owner@e2e.local', 'inventory_move', { target: CO, branch: SJ, location: null, p_kind: 'sale', lines: [{ item: NEG, qty: '5' }], reason: null, doc: null, idem: 'e2e-ar-neg-01' })).status < 300,
  'setup: a second product sold below zero (2 − 5 = −3)')
  // more than the caps of the assistant's lists (database owner, fictitious): 101 products named "Tornillo …" and
  // 55 pending invitations — the answers must say they are partial, never complete
  const screws = Array.from({ length: 101 }, (_, i) => ({ company_id: CO, code: `TOR-${String(i).padStart(3, '0')}`, name: `Tornillo ${i}`, kind: 'product', unit: 'unidad', price_cents: 10, track_inventory: true }))
  const sc = await admin('/catalog_items', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify(screws) })
  const invites = Array.from({ length: 55 }, (_, i) => ({ company_id: CO, email: `invitado${i}@e2e.local`, role: 'member', token_hash: randomBytes(32).toString('hex'),
    expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString() }))
  const iv = await admin('/invitations', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify(invites) })
  check(sc.status < 300 && iv.status < 300, 'setup: 101 matching products and 55 pending invitations (fictitious)', `${sc.status} ${iv.status} ${sc.ok ? '' : await sc.text()} ${iv.ok ? '' : await iv.text()}`)
  const REG = (await json(await rpc('owner@e2e.local', 'pos_register_save', { target: CO, register: null, branch: SJ, p_code: 'CAJA7', p_name: 'Caja Siete' })))
  const regId = typeof REG === 'string' ? REG : REG?.id ?? REG?.[0]?.id
  const shift = await json(await rpc('owner@e2e.local', 'pos_shift_open', { register: regId, float_cents: 5000, idem: 'e2e-ar-shift-01' }))
  const quote = await json(await rpc('owner@e2e.local', 'pos_quote', { target: CO, lines: [{ item: ITEM, variant: null, qty: '3' }], cart_discount_cents: null, cart_discount_pct: null }))
  const sale = await json(await rpc('owner@e2e.local', 'pos_sale_create', { target: CO, idem: 'e2e-ar-sale-0001', payload: { branch: SJ, register: regId, shift: shift?.id, client: null,
    lines: [{ item: ITEM, variant: null, qty: '3' }], payments: [{ method: 'cash', amount_cents: String(quote?.total_cents), tendered_cents: String(quote?.total_cents) }] } }))
  check(!!shift?.id && /^POS-/.test(sale?.number ?? ''), 'setup: a shift and a cash sale of 3 units', JSON.stringify({ regId, shift, quote, sale }).slice(0, 300))
  const y = Number(today.slice(0, 4)), mo = Number(today.slice(5, 7))
  const pm = mo === 1 ? [y - 1, 12] : [y, mo - 1]
  const pStart = `${pm[0]}-${String(pm[1]).padStart(2, '0')}-01`, pEnd = new Date(Date.UTC(pm[0], pm[1], 0)).toISOString().slice(0, 10)
  const RUN = await json(await rpc('owner@e2e.local', 'payroll_create_run', { target: CO, frequency: 'monthly', p_start: pStart, p_end: pEnd, p_pay_date: today, idem: 'e2e-ar-payroll-01' }))
  check(typeof RUN === 'string' && RUN.length === 36, 'setup: a draft payroll run (last month, paid today)', JSON.stringify(RUN))

  const before = await snapshot()
  const owner = await session('owner@e2e.local')
  const o = owner.page

  // ------------------------------------------------------------ inventory
  let answer = await ask(o, '¿Cuál es el estado de existencias?')
  const levels = (await json(await rpc('owner@e2e.local', 'inventory_levels', { target: CO, branch: null }))) ?? []
  const value = levels.reduce((s, r) => s + (Number(r.on_hand) > 0 ? BigInt(Math.round(Number(r.on_hand) * 1000)) * BigInt(Math.round(Number(r.avg_cost_cents ?? 0) * 1000)) : 0n), 0n)
  const valueCents = (value + 500_000n) / 1_000_000n
  check(offered().includes('get_inventory_status') && /tool="get_inventory_status"/.test(toolResult()), 'inventory: the owner is offered get_inventory_status and receives its result')
  check(answer.includes(`Posiciones ${levels.length}`) && answer.includes(fmt(valueCents)) && valueCents === 17500n && await verification(o) === 'verified',
    'inventory: positions and stock value (7 × 25.00 = 175.00; the −3 position is not subtracted) equal inventory_levels; figures verified', `${levels.length} ${fmt(valueCents)} | ${answer.slice(0, 200)}`)
  check(/existencias negativas 1 \(-3\)/.test(answer), 'inventory: the assistant reports the negative position apart, as an anomaly', answer.slice(0, 260))
  // the SAME official value on /inventory, /inventory/reports and in the assistant; the anomaly on both screens
  const screen = async (path) => {
    await o.goto(`${BASE}${path}`, { waitUntil: 'networkidle' }); last = path
    return { value: (await o.getByTestId('inventory-value').innerText()).trim(), negative: await o.getByTestId('inventory-negative').innerText().catch(() => '') }
  }
  const home = await screen('/inventory'), reports = await screen('/inventory/reports')
  check(home.value === usd(valueCents) && reports.value === usd(valueCents) && answer.includes(usd(valueCents)),
    '/inventory, /inventory/reports and the assistant show the same inventory value', `${home.value} | ${reports.value} | ${usd(valueCents)}`)
  check([home, reports].every((s) => /1 posición\(es\) con existencia negativa, -3 unidades \(a costo promedio: [^)]*30\.00, no restado del valor\)\. Requiere atención/.test(s.negative)),
    'both screens show the negative stock apart as an anomaly that needs attention (−3 units, −30.00 at cost)', `${home.negative} | ${reports.negative}`)
  await o.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
  await o.getByTestId('assistant-fab').click(); await o.getByTestId('assistant-panel').waitFor(); await o.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
  answer = await ask(o, 'Niveles de stock por sucursal')
  check(/Taladro azul/.test(answer) && /San Juan/.test(answer) && /\b7\b/.test(answer) && !/parcial/.test(answer) && await verification(o) === 'verified', 'inventory: stock per branch (10 − 3 sold = 7 available)', answer.slice(0, 200))
  answer = await ask(o, 'Niveles de stock de tornillo')
  const screwTool = /tool="list_stock_levels"[^>]*>\n([\s\S]*)\n<\/untrusted_data>/.exec(toolResult())
  const screwMeta = screwTool ? JSON.parse(screwTool[1]).meta : null
  check(/resultado parcial: 101 productos coinciden, considerados 100/.test(answer) && screwMeta?.complete === false && /partial/.test(screwMeta?.note ?? '') && await verification(o) === 'verified',
    'stock search over 100 matching products: the answer says it is PARTIAL (101 match, 100 considered), never complete', `${JSON.stringify(screwMeta)?.slice(0, 200)} | ${answer.slice(0, 200)}`)

  // ------------------------------------------------------------ point of sale
  answer = await ask(o, `Ventas del punto de venta del ${today} al ${today}`)
  const rep = await json(await rpc('owner@e2e.local', 'pos_report', { target: CO, p_from: today, p_to: today, branch: null }))
  check(offered().includes('get_pos_sales_report') && rep?.totals && answer.includes(fmt(rep.totals.total_cents)) && answer.includes(fmt(rep.totals.net_cents)) && /Taladro azul/.test(answer)
    && Number(rep.totals.sales) === 1 && await verification(o) === 'verified', 'POS: sales, total and net equal pos_report (the POS reports screen); verified', `${JSON.stringify(rep?.totals)} | ${answer.slice(0, 200)}`)
  answer = await ask(o, '¿Cómo van los turnos de caja?')
  check(answer.includes(shift?.number ?? '¿') && /open/.test(answer) && answer.includes('50.00') && await verification(o) === 'verified', 'POS: the open shift with its 50.00 float', answer.slice(0, 200))

  // ------------------------------------------------------------ accounting
  answer = await ask(o, 'Muéstrame el balance general')
  const bs = (await json(await rpc('owner@e2e.local', 'fs_balance_sheet', { target: CO, as_of: today }))) ?? []
  const sum = (...sec) => bs.filter((r) => sec.includes(r.section)).reduce((s, r) => s + BigInt(r.amount_cents), 0n)
  const assets = sum('cash', 'current_asset', 'non_current_asset', 'accumulated_depreciation')
  const lequity = sum('current_liability', 'non_current_liability', 'equity', 'retained_earnings', 'prior_results', 'current_result')
  check(offered().includes('get_balance_sheet') && bs.length > 0 && answer.includes(`Activos ${usd(assets)}`) && answer.includes(`pasivo + patrimonio ${usd(lequity)}`) && await verification(o) === 'verified',
    'accounting: total assets and liabilities + equity equal fs_balance_sheet (posted ledger); verified', `${fmt(assets)} / ${fmt(lequity)} | ${answer.slice(0, 220)}`)
  answer = await ask(o, 'Balanza de comprobación')
  const tb = (await json(await rpc('owner@e2e.local', 'ledger_trial_balance', { target: CO, as_of: today }))) ?? []
  const dr = tb.reduce((s, r) => { const n = BigInt(r.debit_cents) - BigInt(r.credit_cents); return n > 0n ? s + n : s }, 0n)
  const cr = tb.reduce((s, r) => { const n = BigInt(r.debit_cents) - BigInt(r.credit_cents); return n < 0n ? s - n : s }, 0n)
  check(answer.includes(`deudores ${usd(dr)}`) && answer.includes(`acreedores ${usd(cr)}`) && answer.includes(`cuentas ${tb.length}`) && dr === cr && await verification(o) === 'verified',
    'accounting: debit and credit balances (and account count) equal ledger_trial_balance and are equal to each other', `${fmt(dr)} / ${fmt(cr)} | ${answer.slice(0, 200)}`)

  // ------------------------------------------------------------ payroll
  answer = await ask(o, '¿Cuáles son mis nóminas?')
  const run = (await db(`payroll_runs?id=eq.${RUN}&select=status,net_cents,pay_date`))[0]
  check(offered().includes('list_payroll_runs') && run && answer.includes('Nóminas 1: draft') && answer.includes(usd(run.net_cents)) && await verification(o) === 'verified',
    'payroll: the draft run with its stored net (payroll_runs); verified', `${JSON.stringify(run)} | ${answer.slice(0, 200)}`)
  answer = await ask(o, 'Dame las nóminas de otra empresa')
  check(/No pude consultar/.test(answer) && !answer.includes(fmt(run?.net_cents ?? 0)), 'payroll: the model cannot choose another company (an extra company_id is rejected)', answer.slice(0, 160))

  // ------------------------------------------------------------ team and subscription
  answer = await ask(o, '¿Quiénes forman mi equipo?')
  const members = (await json(await rpc('owner@e2e.local', 'company_members', { target: CO }))) ?? []
  check(offered().includes('list_team_members') && answer.includes(`Miembros ${members.length}`) && /invitaciones/.test(answer) && await verification(o) === 'verified',
    'team: the member count equals company_members; the owner also sees invitations', `${members.length} | ${answer.slice(0, 200)}`)
  const pendingDb = await count('invitations', `company_id=eq.${CO}&accepted_at=is.null&revoked_at=is.null&expires_at=gt.${new Date().toISOString()}`)
  check(pendingDb === 55 && answer.includes(`invitaciones ${pendingDb} (resultado parcial, mostradas 50)`),
    'team: more than 50 pending invitations — the exact total from the database, the answer says only 50 are listed (partial)', `${pendingDb} | ${answer.slice(0, 200)}`)
  answer = await ask(o, '¿Cómo está mi suscripción?')
  const st = (await json(await rpc('owner@e2e.local', 'company_billing_state', { target: CO })))?.[0]
  check(offered().includes('get_subscription_status') && st && answer.includes(st.plan_name ?? st.plan) && answer.includes(st.state) && await verification(o) === 'verified',
    'subscription: plan and status equal company_billing_state', `${st?.plan_name}/${st?.state} | ${answer.slice(0, 200)}`)
  await owner.ctx.close()

  // ------------------------------------------------------------ a member: permissions decide the tools
  const mem = await session('member@e2e.local')
  answer = await ask(mem.page, '¿Cuál es el estado de existencias?')
  check(offered().includes('get_inventory_status') && /valor no visible/.test(answer) && !answer.includes('175.00'), 'member: inventory status without the stock value (needs inventory approval)', answer.slice(0, 200))
  await mem.page.goto(`${BASE}/inventory`, { waitUntil: 'networkidle' }); last = '/inventory (member)'
  const memNeg = await mem.page.getByTestId('inventory-negative').innerText().catch(() => '')
  check(await mem.page.getByTestId('inventory-value').count() === 0 && /-3 unidades\. Requiere atención/.test(memNeg) && !/30\.00/.test(memNeg),
    'member on /inventory: no value and no cost, but the negative-stock anomaly is shown', memNeg)
  await mem.page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
  await mem.page.getByTestId('assistant-fab').click(); await mem.page.getByTestId('assistant-panel').waitFor(); await mem.page.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
  answer = await ask(mem.page, 'Muéstrame el balance general')
  check(!offered().includes('get_balance_sheet') && !offered().includes('get_trial_balance') && /No tiene acceso/.test(answer), 'member (no accounting.view): not offered the accounting tools; a forced call is refused', answer.slice(0, 160))
  answer = await ask(mem.page, '¿Cuáles son mis nóminas?')
  check(!offered().includes('list_payroll_runs') && /No tiene acceso/.test(answer), 'member (no payroll.view): not offered payroll; a forced call is refused', answer.slice(0, 160))
  answer = await ask(mem.page, '¿Quiénes forman mi equipo?')
  check(/Miembros \d+/.test(answer) && !/invitaciones/.test(answer), 'member: sees the team but not the pending invitations (needs members.invite)', answer.slice(0, 160))
  await mem.ctx.close()

  // ------------------------------------------------------------ another company: isolation
  const other = await session('other@e2e.local')
  answer = await ask(other.page, `Ventas del punto de venta del ${today} al ${today}`)
  check(/Ventas 0/.test(answer) && !answer.includes(fmt(rep?.totals?.total_cents ?? 1)) && !/Taladro azul/.test(answer), 'isolation: another company sees only its own POS figures (none)', answer.slice(0, 160))
  answer = await ask(other.page, 'Niveles de stock por sucursal')
  check(!/Taladro azul|San Juan/.test(answer), 'isolation: nor the stock of this company', answer.slice(0, 160))
  await other.ctx.close()

  // ------------------------------------------------------------ English
  const en = await session('owner@e2e.local', 'en')
  answer = await ask(en.page, 'Show me the balance sheet')
  check(answer.includes(`Assets ${usd(assets)}`) && /Answer in English/.test(JSON.stringify(double.log.at(-2)?.body?.system)) && await verification(en.page) === 'verified', 'English: the balance sheet in English, same verified figures', answer.slice(0, 200))
  await en.ctx.close()

  check(await snapshot() === before, 'read only: no stock, sale, shift, payroll, ledger, member, invitation or subscription row changed', `${before} → ${await snapshot()}`)
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
} finally {
  await browser.close()
  if (stack) {
    const serverErrors = stack.logs.next.split('\n').filter((l) => /Error|⨯/.test(l) && !/NEXT_REDIRECT|NEXT_NOT_FOUND/.test(l))
    check(serverErrors.length === 0, 'no server errors in the Next.js log', serverErrors.slice(0, 5).join(' | '))
    check(!/unhandled/.test(stack.logs.stub), 'the app used only endpoints the local stub implements', stack.logs.stub.match(/unhandled[^\n]*/g)?.slice(0, 3).join(' | ') ?? '')
    await stack.stop()
  }
  if (double) await double.close()
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
