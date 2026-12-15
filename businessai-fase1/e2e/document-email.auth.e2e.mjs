#!/usr/bin/env node
/**
 * Sending an issued invoice or quote by e-mail, LOCAL stack only (draft 0047 applied), with a local Resend TEST
 * DOUBLE on 127.0.0.1 (RESEND_BASE_URL; the app accepts only a loopback URL there). No real e-mail leaves this
 * machine and the API key is fictitious. It checks that:
 *   - from the document screen, with the review box ticked, exactly one e-mail reaches the provider with the
 *     client's address, the document number and the amount, and it is logged as sent (origin screen);
 *   - replaying the SAME submission (same idempotency key) does not e-mail the client again;
 *   - a provider error is recorded as failed, reported on screen, and never shown as sent;
 *   - the assistant's level-4 e-mail action, confirmed with review box + tap, sends once (origin assistant);
 *   - drafts have no send panel; another company cannot start a send of this company's document.
 *
 *   npm run build && PSQL=… DB=ba_e2e_email bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_email -f supabase/migrations/0046_assistant_action_kinds.sql -f supabase/migrations/0047_assistant_writes.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_email node e2e/document-email.auth.e2e.mjs
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3700)
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const RESEND_KEY = `re_localtestdouble_${randomBytes(6).toString('hex')}`   // fictitious, only reaches the double below
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'
const ISSUED = 'e4000000-0000-4000-8000-000000000003'   // invoice, sent, Cliente Uno <uno@e2e.local>
const QUOTE = 'e4000000-0000-4000-8000-000000000004'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }

// ------------------------------------------------------------ Resend test double (records, never delivers)
const mail = []
const resend = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    const body = (() => { try { return JSON.parse(raw) } catch { return null } })()
    const auth = req.headers.authorization === `Bearer ${RESEND_KEY}`
    mail.push({ path: req.url, auth, body })
    if (!auth || req.url !== '/emails') { res.writeHead(401); return res.end('{}') }
    if (body?.to?.[0]?.startsWith('falla')) { res.writeHead(503, { 'content-type': 'application/json' }); return res.end('{"message":"unavailable"}') }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `em_${mail.length}` }))
  })
})
await new Promise((r) => resend.listen(PORT + 4, '127.0.0.1', r))

const browser = await chromium.launch()
const consoleErrors = []
let stack = null, double = null

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_email',
    nextEnv: { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ke2e:${SERVER_SECRET}`,
      RESEND_API_KEY: RESEND_KEY, EMAIL_FROM: 'facturas@e2e.local', RESEND_BASE_URL: `http://127.0.0.1:${PORT + 4}` } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const sends = () => mail.filter((m) => m.auth && m.path === '/emails')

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
  const panel = (page) => page.getByTestId('document-email')
  async function openDoc(page, id) { await page.goto(`${BASE}/documents/${id}`, { waitUntil: 'networkidle' }); last = `/documents/${id}` }
  async function submit(page, { recipient, message } = {}) {
    if (recipient !== undefined) await panel(page).locator('input[name="recipient"]').fill(recipient)
    if (message) await panel(page).locator('textarea[name="message"]').fill(message)
    await panel(page).locator('input[name="reviewed"]').check()
    await Promise.all([page.waitForURL(/[?&](done|actionError)=/, { timeout: 30000 }), panel(page).getByRole('button', { name: 'Enviar por correo' }).click()])
    return new URL(page.url()).searchParams
  }

  check((await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ke2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the server key is registered')
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })
  const docNo = (await db(`documents?id=eq.${ISSUED}&select=document_number,total`))[0]

  // ------------------------------------------------------------ the screen: one send, then a replay
  const owner = await session('owner@e2e.local')
  const o = owner.page
  await openDoc(o, ISSUED)
  check(await panel(o).locator('input[name="recipient"]').inputValue() === 'uno@e2e.local', 'screen: the send form is prefilled with the client\'s e-mail on file')
  // capture the exact submission (with its idempotency key) to replay it afterwards
  let captured = null
  await o.route('**/documents/**', async (route) => { const r = route.request(); if (r.method() === 'POST' && !captured) captured = { url: r.url(), headers: r.headers(), body: r.postDataBuffer() }; await route.continue() })
  let q = await submit(o, { message: 'Gracias por su preferencia.' })
  await o.unroute('**/documents/**')
  const first = sends()
  const row1 = await db(`document_emails?document_id=eq.${ISSUED}&select=status,origin,recipient,provider_id,sent_by`)
  check(q.get('done') === 'emailed' && first.length === 1 && first[0].body.to?.[0] === 'uno@e2e.local' && first[0].body.subject.includes(docNo.document_number)
    && first[0].body.text.includes('1,337.50') && first[0].body.text.includes('Gracias por su preferencia.') && /facturas@e2e\.local/.test(first[0].body.from),
  'screen: exactly one e-mail reaches the provider with the client, the number, the total 1,337.50 and the message', JSON.stringify(first.map((m) => m.body)).slice(0, 300))
  check(row1.length === 1 && row1[0].status === 'sent' && row1[0].origin === 'screen' && row1[0].provider_id === 'em_1', 'screen: logged once as sent from the screen with the provider id', JSON.stringify(row1))
  check(/Documento enviado por correo/.test(await o.locator('body').innerText()) && /uno@e2e\.local · Enviado/.test(await panel(o).innerText()), 'screen: success message and the send appears in the history')

  const replay = captured ? await o.request.fetch(captured.url, { method: 'POST', headers: captured.headers, data: captured.body, maxRedirects: 0 }) : null
  const replayTarget = replay ? `${replay.headers()['x-action-redirect'] ?? ''} ${replay.headers().location ?? ''}` : ''
  check(!!captured && /email_already/.test(replayTarget) && sends().length === 1 && (await count('document_emails', `document_id=eq.${ISSUED}`)) === 1,
    'idempotency: replaying the same submission does not e-mail the client again (already sent)', `${replay?.status()} ${replayTarget} sends=${sends().length}`)

  // ------------------------------------------------------------ provider failure
  await openDoc(o, ISSUED)
  q = await submit(o, { recipient: 'falla@e2e.local' })
  const failedRow = (await db(`document_emails?document_id=eq.${ISSUED}&recipient=eq.falla@e2e.local&select=status,error`))[0]
  check(q.get('actionError') === 'email_failed' && failedRow?.status === 'failed' && sends().length === 2 && /Falló/.test(await panel(o).innerText()),
    'provider error: recorded as failed (one attempt), reported on screen, never shown as sent', `${q} ${JSON.stringify(failedRow)}`)

  // ------------------------------------------------------------ drafts and other companies
  const DRAFT = randomUUID()
  await admin('/documents', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ id: DRAFT, company_id: CO, client_id: 'e3000000-0000-4000-8000-000000000001',
    created_by: 'e1000000-0000-4000-8000-000000000001', document_type: 'invoice', document_number: 'x', status: 'draft', subtotal: 10, tax: 0, total: 10, items: [] }) })
  await openDoc(o, DRAFT)
  check(await panel(o).count() === 0, 'a draft has no send panel (issue it first)')
  const forged = await api('other@e2e.local', '/rest/v1/rpc/document_email_start', { method: 'POST', body: JSON.stringify({ doc: ISSUED, p_recipient: 'x@e2e.local', p_subject: 'x', p_origin: 'screen', idem: randomUUID() }) })
  check(forged.status >= 400 && /DOCUMENT_NOT_FOUND/.test(await forged.text()) && (await count('document_emails')) === 2, 'isolation: another company cannot start a send of this company\'s document')

  // ------------------------------------------------------------ a role without documents.edit: no send form
  const rp = await admin('/role_permissions?role=eq.member&permission_key=eq.documents.edit', { method: 'DELETE', headers: { prefer: 'return=minimal' } })
  const mem = await session('member@e2e.local')
  await openDoc(mem.page, ISSUED)
  const memPanel = await panel(mem.page).innerText().catch(() => '')
  check(rp.status < 300 && await panel(mem.page).locator('form').count() === 0 && /no permite enviar/.test(memPanel) && /uno@e2e\.local · Enviado/.test(memPanel),
    'a member without documents.edit sees the send history but no send form', memPanel.slice(0, 200))
  const memTry = await api('member@e2e.local', '/rest/v1/rpc/document_email_start', { method: 'POST', body: JSON.stringify({ doc: ISSUED, p_recipient: 'x@e2e.local', p_subject: 'x', p_origin: 'screen', idem: randomUUID() }) })
  check(memTry.status >= 400 && /FORBIDDEN/.test(await memTry.text()), '… and the database refuses a send started directly (FORBIDDEN)')
  await mem.ctx.close()
  await admin('/role_permissions', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ role: 'member', permission_key: 'documents.edit' }) })

  // ------------------------------------------------------------ the assistant's level-4 e-mail, confirmed on screen
  await o.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' }); last = '/dashboard (assistant)'
  await o.getByTestId('assistant-fab').click(); await o.getByTestId('assistant-panel').waitFor(); await o.getByTestId('assistant-chat').waitFor({ timeout: 15000 })
  const input = o.locator('textarea[id^="assistant-input"]').first()
  await input.fill(`Envía por correo el documento ${QUOTE}`); await input.press('Enter')
  const card = o.getByTestId('assistant-action').last()
  await card.waitFor({ timeout: 40000 })
  check(sends().length === 2, 'assistant: proposing sends nothing')
  await card.getByTestId('assistant-reviewed').check()
  await card.getByRole('button', { name: /Confirmar/ }).click()
  await o.waitForFunction(() => { const c = [...document.querySelectorAll('[data-testid="assistant-action"]')].at(-1); return c && ['executed', 'failed'].includes(c.dataset.status) }, null, { timeout: 30000 }).catch(() => {})
  const viaAssistant = await db(`document_emails?document_id=eq.${QUOTE}&select=status,origin,recipient`)
  check(await card.getAttribute('data-status') === 'executed' && sends().length === 3 && viaAssistant.length === 1 && viaAssistant[0].origin === 'assistant' && viaAssistant[0].status === 'sent',
    'assistant: the confirmed level-4 action sends exactly once, logged with origin assistant', JSON.stringify(viaAssistant))
  await openDoc(o, QUOTE)
  check(/desde el asistente/.test(await panel(o).innerText()), 'the document history shows the send came from the assistant')
  await owner.ctx.close()

  check(mail.every((m) => m.auth), 'the provider double only received requests with the configured (fictitious) key')
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
} finally {
  await browser.close()
  if (stack) {
    const serverErrors = stack.logs.next.split('\n').filter((l) => /Error|⨯/.test(l) && !/NEXT_REDIRECT|NEXT_NOT_FOUND/.test(l))
    check(serverErrors.length === 0, 'no server errors in the Next.js log', serverErrors.slice(0, 5).join(' | '))
    check(!stack.logs.next.includes(RESEND_KEY), 'the e-mail API key never appears in the server log')
    await stack.stop()
  }
  if (double) await double.close()
  resend.close()
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
