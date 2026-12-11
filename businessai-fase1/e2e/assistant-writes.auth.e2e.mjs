#!/usr/bin/env node
/**
 * BusinessAI Assistant, Phases 3/4 (WRITE and IMPORTANT actions) in the browser, LOCAL stack only, with drafts
 * 0046 + 0047 applied to the local database. The real code path (SDK, router, tool loop, permissions, RLS,
 * assistant_propose / assistant_decide / assistant_decide_strong) against the local Messages-API TEST DOUBLE.
 * It checks that:
 *   - level 3 (write): the card shows BEFORE / AFTER; only the Confirm tap changes the client, the catalog price or
 *     the opportunity stage; a record edited meanwhile is refused (changed_meanwhile) and nothing is overwritten;
 *   - level 4 (important): issuing a draft and e-mailing a document need the review box AND the digest of the
 *     reviewed payload; the plain confirmation and a wrong digest are refused by the database;
 *   - without RESEND_API_KEY the e-mail is reported as not configured and nothing is logged or sent;
 *   - a member without catalog.manage is not offered the catalog tool; another company cannot touch this one;
 *   - no payment, ledger entry, payroll run or membership is created: the assistant never moves money.
 *
 *   npm run build && PSQL=… DB=ba_e2e_writes bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_writes -f supabase/migrations/0046_assistant_action_kinds.sql -f supabase/migrations/0047_assistant_writes.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_writes node e2e/assistant-writes.auth.e2e.mjs
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3650)
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'
const CLIENT = 'e3000000-0000-4000-8000-000000000001'
const ISSUED = 'e4000000-0000-4000-8000-000000000003'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null, double = null

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  // no RESEND_API_KEY / EMAIL_FROM on purpose: sending must be reported as not configured
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_writes',
    nextEnv: { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ke2e:${SERVER_SECRET}`, RESEND_API_KEY: '', EMAIL_FROM: '' } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const rpc = (email, fn, args) => api(email, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) })
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const MONEY = ['payments', 'payroll_runs', 'memberships', 'bill_payments', 'invitations']
  const snapshot = async () => (await Promise.all(MONEY.map((t) => count(t)))).join('/')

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
    await openAssistant(page)
    return { ctx, page }
  }
  async function openAssistant(page) {
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' }); last = '/dashboard'
    await page.getByTestId('assistant-fab').click(); await page.getByTestId('assistant-panel').waitFor(); await page.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
  }
  async function ask(page, question) {
    last = question
    const before = await page.getByTestId('assistant-answer').count()
    const input = page.locator('textarea[id^="assistant-input"]').first()
    await input.fill(question); await input.press('Enter')
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="assistant-answer"]').length > n && !document.querySelector('[data-testid="assistant-live"]'), before, { timeout: 40000 }).catch(() => {})
    return (await page.getByTestId('assistant-answer').allInnerTexts()).at(-1) ?? ''
  }
  const offered = () => (double.log.at(-2)?.body?.tools ?? []).map((t) => t.name)
  const card = (page) => page.getByTestId('assistant-action').last()
  const lastAction = async () => (await db(`assistant_actions?company_id=eq.${CO}&order=created_at.desc&limit=1&select=id,kind,level,status,error,confirm_digest,payload`))[0]
  /** taps a button of the last card and waits until the card leaves the given status */
  async function tap(page, name, from = 'proposed') {
    await card(page).getByRole('button', { name }).click()
    await page.waitForFunction((s) => { const c = [...document.querySelectorAll('[data-testid="assistant-action"]')].at(-1); return c && !['confirmed', 'executing', s].includes(c.dataset.status) }, from, { timeout: 30000 }).catch(() => {})
    return card(page).getAttribute('data-status')
  }

  // ------------------------------------------------------------ setup (database owner / module functions)
  check((await admin('/document_emails?limit=1')).ok, 'setup: draft 0047 is applied to this local database (document_emails exists)')
  check((await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ke2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the server key is registered in the database')
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })
  const ITEM = (await json(await rpc('owner@e2e.local', 'catalog_save', { target: CO, item: null, p_code: 'SRV-9', p_name: 'Servicio azul', p_description: null, p_kind: 'service', p_unit: 'hora',
    p_price_cents: 4000, p_tax_rate: null, p_track_inventory: false, expected_version: null })))?.[0]?.id
  const OPP = await json(await rpc('owner@e2e.local', 'crm_save_opportunity', { target: CO, opp: null, client: CLIENT, contact: null, p_name: 'Renovación anual', p_description: null,
    p_amount_cents: 250000, p_probability_bp: null, p_expected_close: null, owner: null, p_source: null, branch: null, stage: null, expected_version: null, idem: randomUUID() }))
  const DRAFT = randomUUID(), startedAt = new Date().toISOString()
  const ins = await admin('/documents', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ id: DRAFT, company_id: CO, client_id: CLIENT, created_by: 'e1000000-0000-4000-8000-000000000001',
    document_type: 'invoice', document_number: 'x', status: 'draft', subtotal: 300, tax: 21, total: 321, items: [{ description: 'Consultoría', quantity: 2, unit_price: 150, amount: 300 }] }) })
  check(!!ITEM && typeof OPP === 'string' && ins.status < 300, 'setup: a catalog service at 40.00, an open opportunity and a DRAFT invoice of 321.00 (fictitious)', `${ITEM} ${JSON.stringify(OPP)} ${ins.status} ${ins.ok ? '' : await ins.text()}`)
  const before = await snapshot(), journalBefore = await count('journal_entries')

  const owner = await session('owner@e2e.local')
  const o = owner.page

  // ------------------------------------------------------------ level 3: client phone, BEFORE / AFTER, Confirm
  await ask(o, `Cambia el teléfono del cliente ${CLIENT} a 787-555-0142`)
  let a = await lastAction()
  check(offered().includes('propose_client_update') && a?.kind === 'client_update' && a?.level === 'write' && a?.status === 'proposed', 'write: the owner is offered propose_client_update; a level-3 proposal is stored', JSON.stringify(a)?.slice(0, 200))
  const ba = (await card(o).getByTestId('assistant-before-after').innerText().catch(() => ''))
  check(await card(o).getAttribute('data-level') === 'write' && /787-555-0142/.test(ba), 'write: the card shows BEFORE and AFTER (new phone 787-555-0142)', ba.slice(0, 200))
  check((await db(`clients?id=eq.${CLIENT}&select=phone`))[0]?.phone !== '787-555-0142', 'write: nothing changes before the Confirm tap')
  let st = await tap(o, 'Confirmar')
  check(st === 'executed' && (await db(`clients?id=eq.${CLIENT}&select=phone`))[0]?.phone === '787-555-0142', 'write: Confirm updates the client phone', `${st} ${JSON.stringify(await lastAction())?.slice(0, 200)}`)

  // edited meanwhile on screen: the confirmation is refused, the newer value is kept
  await ask(o, `Cambia el teléfono del cliente ${CLIENT} a 787-555-0143`)
  await admin(`/clients?id=eq.${CLIENT}`, { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ phone: '787-555-0999' }) })
  st = await tap(o, 'Confirmar')
  a = await lastAction()
  check(st === 'failed' && a?.error === 'changed_meanwhile' && (await db(`clients?id=eq.${CLIENT}&select=phone`))[0]?.phone === '787-555-0999',
    'write: a client edited after the proposal is refused (changed_meanwhile) and not overwritten', `${st} ${a?.error}`)

  // ------------------------------------------------------------ level 3: catalog price and opportunity stage
  await ask(o, `Cambia el precio del servicio ${ITEM} a 45.50`)
  check(offered().includes('propose_catalog_item_update') && /45\.50/.test(await card(o).innerText()), 'write: catalog price proposal shows 40.00 → 45.50', (await card(o).innerText()).slice(0, 200))
  st = await tap(o, 'Confirmar')
  const item = (await db(`catalog_items?id=eq.${ITEM}&select=price_cents,version`))[0]
  check(st === 'executed' && Number(item?.price_cents) === 4550, 'write: Confirm saves the new price through catalog_save (4550 cents)', JSON.stringify(item))

  await ask(o, `Mueve la oportunidad ${OPP} a la etapa proposal`)
  st = await tap(o, 'Confirmar')
  const opp = (await db(`crm_opportunities?id=eq.${OPP}&select=stage_id,crm_pipeline_stages(key)`))[0]
  check(offered().includes('propose_opportunity_move') && st === 'executed' && opp?.crm_pipeline_stages?.key === 'proposal', 'write: Confirm moves the opportunity through crm_move_opportunity', `${st} ${JSON.stringify(opp)}`)

  // a cancelled proposal changes nothing
  await ask(o, `Cambia el precio del servicio ${ITEM} a 99.00`)
  st = await tap(o, 'Cancelar')
  check(st === 'cancelled' && Number((await db(`catalog_items?id=eq.${ITEM}&select=price_cents`))[0]?.price_cents) === 4550, 'write: Cancel leaves the price unchanged', st)

  // ------------------------------------------------------------ level 4: issue a draft (reinforced confirmation)
  await ask(o, `Emite el documento ${DRAFT}`)
  a = await lastAction()
  const review = await card(o).getByTestId('assistant-review').innerText().catch(() => '')
  check(a?.kind === 'document_issue' && a?.level === 'important' && /^[0-9a-f]{64}$/.test(a?.confirm_digest ?? '') && await card(o).getAttribute('data-level') === 'important' && /321\.00/.test(review) && /Cliente Uno/.test(review),
    'important: the issue proposal is level 4 with a digest; the card shows client and total 321.00', `${JSON.stringify({ k: a?.kind, l: a?.level })} | ${review.slice(0, 200)}`)
  const confirmBtn = card(o).getByRole('button', { name: /Confirmar/ })
  check(await confirmBtn.isDisabled(), 'important: the confirm button stays disabled until the review box is ticked')
  // straight to the database, bypassing the card: the plain confirmation and a wrong digest are refused
  const plain = await rpc('owner@e2e.local', 'assistant_decide', { act: a.id, decision: 'confirm', request_key: randomUUID() })
  const wrong = await json(await rpc('owner@e2e.local', 'assistant_decide_strong', { act: a.id, request_key: randomUUID(), digest: '0'.repeat(64) }))
  const still = await lastAction()
  check(plain.status >= 400 && /strong_confirmation_required/.test(await plain.text()), 'important: assistant_decide (plain confirmation) is refused for a level-4 action')
  check((!wrong || (Array.isArray(wrong) && wrong.length === 0)) && still?.status === 'proposed' && (await count('assistant_events', `action_id=eq.${a.id}&event=eq.action_confirm_mismatch`)) === 1,
    'important: a wrong digest confirms nothing and is logged as action_confirm_mismatch', `${JSON.stringify(wrong)} ${still?.status}`)
  await card(o).getByTestId('assistant-reviewed').check()
  st = await tap(o, /Confirmar/)
  check(st === 'executed' && (await db(`documents?id=eq.${DRAFT}&select=status`))[0]?.status === 'sent', 'important: review box + tap issues the draft (status sent)', `${st} ${JSON.stringify(await lastAction())?.slice(0, 200)}`)

  // ------------------------------------------------------------ level 4: e-mail an issued document, Resend not configured
  await ask(o, `Envía por correo el documento ${ISSUED}`)
  a = await lastAction()
  const er = await card(o).getByTestId('assistant-review').innerText().catch(() => '')
  check(offered().includes('propose_document_email') && a?.kind === 'document_email' && /uno@e2e\.local/.test(er), 'important: the e-mail proposal shows the recipient on file (uno@e2e.local)', er.slice(0, 200))
  await card(o).getByTestId('assistant-reviewed').check()
  st = await tap(o, /Confirmar/)
  a = await lastAction()
  check(st === 'failed' && a?.error === 'email_not_configured' && (await count('document_emails')) === 0, 'important: without RESEND_API_KEY the send is reported as not configured; nothing logged or sent', `${st} ${a?.error}`)
  await o.goto(`${BASE}/documents/${ISSUED}`, { waitUntil: 'networkidle' }); last = `/documents/${ISSUED}`
  const panel = await o.getByTestId('document-email').innerText().catch(() => '')
  check(/no está configurado/.test(panel) && await o.locator('[data-testid="document-email"] form').count() === 0, 'screen: the document page explains that e-mail is not configured and offers no send form', panel.slice(0, 200))
  await owner.ctx.close()

  // ------------------------------------------------------------ a member: no catalog.manage
  const mem = await session('member@e2e.local')
  const answer = await ask(mem.page, `Cambia el precio del servicio ${ITEM} a 1.00`)
  check(!offered().includes('propose_catalog_item_update') && offered().includes('propose_client_update') && /No tiene acceso|No pude/.test(answer)
    && Number((await db(`catalog_items?id=eq.${ITEM}&select=price_cents`))[0]?.price_cents) === 4550, 'member (no catalog.manage): not offered the catalog tool; a forced call is refused; price unchanged', answer.slice(0, 160))
  await mem.ctx.close()

  // ------------------------------------------------------------ another company: isolation
  const nBefore = await count('assistant_actions', `company_id=eq.${CO}`)
  const other = await session('other@e2e.local')
  await ask(other.page, `Cambia el teléfono del cliente ${CLIENT} a 000-000-0000`)
  await ask(other.page, `Emite el documento ${ISSUED}`)
  check(await other.page.getByTestId('assistant-action').count() === 0 && (await count('assistant_actions', `company_id=eq.${CO}`)) === nBefore
    && (await db(`clients?id=eq.${CLIENT}&select=phone`))[0]?.phone === '787-555-0999', 'isolation: another company cannot propose changes to this company\'s client or document')
  await other.ctx.close()

  check(await snapshot() === before, 'no money moved: no payment, payroll run, bill payment, member or invitation was created', `${before} → ${await snapshot()}`)
  // issuing an invoice recognizes the receivable (the invoice's own posting, as on screen); nothing else is posted
  const posted = await db(`journal_entries?created_at=gt.${encodeURIComponent(startedAt)}&select=source,source_id`)
  check(await count('journal_entries') === journalBefore + 1 && posted.length === 1 && posted[0].source === 'invoice' && posted[0].source_id === DRAFT,
    'ledger: the only new entry is the issued invoice\'s own posting (source invoice); no payment or other entry', JSON.stringify(posted))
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
