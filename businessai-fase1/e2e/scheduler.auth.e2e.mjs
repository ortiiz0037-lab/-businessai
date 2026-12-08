#!/usr/bin/env node
/**
 * The scheduler pass (/api/cron/run, draft 0048), LOCAL stack only, with a local Resend TEST DOUBLE on
 * 127.0.0.1 (no real e-mail leaves this machine; every key is fictitious and generated per run). It checks that:
 *   - the endpoint refuses without CRON_SECRET or with a wrong one, and needs no user session;
 *   - a pass turns due recurring expenses into bills (submitted for approval, never approved or paid) and queues
 *     collection reminders; a second pass repeats nothing;
 *   - automatic sending starts OFF; turning it on from /receivables/settings needs an explicit confirmation;
 *     then the next pass e-mails the reminder exactly once with the company template, and records it as sent;
 *   - no payment, bill payment or expense entry is created.
 *
 *   npm run build && PSQL=… DB=ba_e2e_sched bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_sched -f supabase/migrations/0048_scheduler.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_sched node e2e/scheduler.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3800)
const RESEND_KEY = `re_localtestdouble_${randomBytes(6).toString('hex')}`
const CRON_SECRET = randomBytes(32).toString('hex')
const CO = 'e2000000-0000-4000-8000-000000000001'
const VENDOR = 'e5000000-0000-4000-8000-000000000001'
const OVERDUE = 'e4000000-0000-4000-8000-000000000001'   // invoice due 30 days ago, 1,000.00 open

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }

const mail = []
const resend = createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => { raw += c })
  req.on('end', () => {
    mail.push({ auth: req.headers.authorization === `Bearer ${RESEND_KEY}`, body: (() => { try { return JSON.parse(raw) } catch { return null } })() })
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: `em_${mail.length}` }))
  })
})
await new Promise((r) => resend.listen(PORT + 4, '127.0.0.1', r))
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_sched',
    serviceRole: true, nextEnv: { CRON_SECRET, RESEND_API_KEY: RESEND_KEY, EMAIL_FROM: 'cobros@e2e.local', RESEND_BASE_URL: `http://127.0.0.1:${PORT + 4}` } })
  const { BASE, PASSWORD, api, admin, count } = stack
  const json = async (r) => { try { return await r.json() } catch { return null } }
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const cron = (secret) => fetch(`${BASE}/api/cron/run`, { headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` }, redirect: 'manual' })
  const job = (r, name) => r?.jobs?.find((j) => j.job === name)
  const money = async () => [await count('payments'), await count('bill_payments'), await count('journal_entries', 'source=in.(bill,bill_payment,payroll,payroll_payment)')].join('/')

  // ------------------------------------------------------------ the endpoint
  last = '/api/cron/run'
  let r = await cron(undefined)
  check(r.status === 401, 'no secret: 401 (and no redirect to the login page)', String(r.status))
  r = await cron('x'.repeat(64))
  check(r.status === 401, 'wrong secret: 401', String(r.status))
  check((await db('scheduler_runs?select=id')).length === 0, 'refused calls ran nothing')

  // ------------------------------------------------------------ data (database owner, fictitious)
  const cat = (await db(`expense_categories?company_id=eq.${CO}&select=id&order=name&limit=1`))[0]?.id
  const start = new Date(Date.now() - 32 * 86_400_000).toISOString().slice(0, 10)
  const rec = await admin('/recurring_expenses', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ company_id: CO, vendor_id: VENDOR, category_id: cat,
    description: 'Renta mensual', amount_cents: 150000, frequency: 'monthly', start_date: start, due_days: 10, auto_submit: true }) })
  const st = await api('owner@e2e.local', '/rest/v1/rpc/ar_save_settings', { method: 'POST', body: JSON.stringify({ target: CO, enabled: true, offsets: [30], lang: 'es',
    sender: 'Finanzas E2E', reply: 'hola@e2e.local', msg_es: null, msg_en: null }) })
  check(rec.status < 300 && st.status < 300, 'setup: a monthly rent started 32 days ago (auto-submit) and reminders 30 days after due', `${rec.status} ${st.status} ${rec.ok ? '' : await rec.text()}`)
  const before = await money()

  // ------------------------------------------------------------ first pass
  r = await cron(CRON_SECRET)
  let out = await json(r)
  const bills = await db(`bills?company_id=eq.${CO}&recurring_id=not.is.null&select=status,total_cents,submitted_by`)
  check(r.status === 200 && out?.ok && job(out, 'recurring_bills')?.items === 2 && bills.length === 2 && bills.every((b) => b.status === 'pending_approval' && Number(b.total_cents) === 150000 && b.submitted_by === null),
    'pass 1: two due periods become bills of 1,500.00 submitted for approval by the system', JSON.stringify({ out, bills }).slice(0, 300))
  const queued = await db(`collection_reminders?document_id=eq.${OVERDUE}&select=status,to_email,attempts`)
  check(job(out, 'ar_refresh')?.items === 1 && queued.length === 1 && queued[0].status === 'pending' && queued[0].to_email === 'uno@e2e.local',
    'pass 1: the reminder of the overdue invoice is queued (pending, to the client on file)', JSON.stringify(queued))
  check(out?.reminders?.claimed === 0 && mail.length === 0, 'automatic sending is OFF by default: nothing is e-mailed')

  r = await cron(CRON_SECRET); out = await json(r)
  check(out?.ok && job(out, 'recurring_bills')?.items === 0 && job(out, 'ar_refresh')?.items === 0 && (await count('bills', 'recurring_id=not.is.null')) === 2,
    'pass 2: nothing is created twice', JSON.stringify(out?.jobs))

  // ------------------------------------------------------------ turning automatic sending on (the screen)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${page.url().replace(BASE, '')}: ${m.text()}`) })
  page.on('response', (x) => { if (x.status() >= 500) consoleErrors.push(`HTTP ${x.status()} ${x.url().replace(BASE, '')}`) })
  await page.goto(`${BASE}/login`)
  await page.fill('input[name="email"]', 'owner@e2e.local'); await page.fill('input[name="password"]', PASSWORD)
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
  await page.goto(`${BASE}/receivables/settings`, { waitUntil: 'networkidle' }); last = '/receivables/settings'
  const form = page.getByTestId('reminder-auto-send')
  check(/Desactivado/.test(await form.innerText()), 'the settings page shows automatic sending OFF')
  await form.locator('input[name="auto_send"]').check()
  await Promise.all([page.waitForURL(/error=/, { timeout: 20000 }), form.getByRole('button').click()])
  check(/Marque la casilla de confirmación/.test(await page.locator('body').innerText()) && !(await db(`collection_settings?company_id=eq.${CO}&select=auto_send`))[0]?.auto_send,
    'turning it on without the explicit confirmation is refused')
  await page.getByTestId('reminder-auto-send').locator('input[name="auto_send"]').check()
  await page.getByTestId('reminder-auto-send').locator('input[name="confirm"]').check()
  await Promise.all([page.waitForURL(/done=auto_send_on/, { timeout: 20000 }), page.getByTestId('reminder-auto-send').getByRole('button').click()])
  check((await db(`collection_settings?company_id=eq.${CO}&select=auto_send`))[0]?.auto_send === true && /Activado/.test(await page.getByTestId('reminder-auto-send').innerText()),
    'with the confirmation it is turned on (and shown as on)')
  // without draft 0050 the control page shows the passes read-only and says why there are no controls
  await page.goto(`${BASE}/settings/automation`, { waitUntil: 'networkidle' }); last = '/settings/automation'
  check(await page.getByTestId('automation-run').count() > 0 && await page.getByTestId('automation-no-controls').count() === 1 && await page.getByTestId('automation-run-now').count() === 0,
    '/settings/automation (0048 only): the run history is shown; no pause / run-now controls, with the reason')
  await ctx.close()

  // ------------------------------------------------------------ the next pass sends it once
  r = await cron(CRON_SECRET); out = await json(r)
  const sent = mail.filter((m) => m.auth)
  const after = await db(`collection_reminders?document_id=eq.${OVERDUE}&select=status,attempts,sent_at`)
  check(out?.reminders?.sent === 1 && sent.length === 1 && sent[0].body?.to?.[0] === 'uno@e2e.local' && /Recordatorio de pago: factura/.test(sent[0].body?.subject ?? '')
    && /1,000\.00/.test(sent[0].body?.text ?? '') && /Finanzas E2E/.test(sent[0].body?.from ?? '') && sent[0].body?.reply_to === 'hola@e2e.local',
  'pass 3: the reminder is e-mailed once with the company template, the open balance 1,000.00, sender and reply-to', JSON.stringify(sent.map((m) => m.body)).slice(0, 300))
  check(after[0]?.status === 'sent' && after[0]?.attempts === 1 && !!after[0]?.sent_at, 'it is recorded as sent (1 attempt)', JSON.stringify(after))
  r = await cron(CRON_SECRET); out = await json(r)
  check(out?.reminders?.claimed === 0 && mail.length === 1, 'pass 4: a sent reminder is never e-mailed again')

  // ------------------------------------------------------------ the external trigger (Staging has no Vercel Cron)
  const { triggerPass } = await import('../scripts/scheduler/trigger-pass.mjs')
  const tp = (secret, extra = {}) => triggerPass({ SCHEDULER_URL: BASE, CRON_SECRET: secret, EXPECT_ENV: 'local', ...extra })
  let t = await tp('w'.repeat(64))
  check(t.exit === 1 && t.lines[0] === 'HTTP 401' && t.lines.some((l) => /refused the secret/.test(l)), 'trigger script: a wrong secret is reported as 401 (exit 1)', t.lines.join(' | '))
  t = await tp(CRON_SECRET)
  check(t.exit === 0 && t.lines.includes('ok: true') && t.lines.some((l) => /^job recurring_bills: companies=\d+ items=0 errors=0$/.test(l))
    && !t.lines.join('\n').includes(CRON_SECRET), 'trigger script: the right secret runs one pass (exit 0) and prints only counts, never the secret', t.lines.join(' | '))
  t = await tp(CRON_SECRET, { EXPECT_ENV: 'staging', SCHEDULER_URL: 'https://mybusinessai.site' })
  check(t.exit === 2 && /production host/.test(t.lines.join(' ')), 'trigger script: refuses a production host when told it is Staging (nothing is called)', t.lines.join(' | '))
  r = await cron('é'.repeat(CRON_SECRET.length))
  check(r.status === 401, 'a bearer with non-ASCII characters of the same length is a 401, not a server error', String(r.status))

  const runs = await db(`scheduler_runs?company_id=eq.${CO}&select=job,status`)
  check(runs.length > 0 && runs.every((x) => x.status === 'ok'), 'every pass is in the run log of the company, without errors', JSON.stringify(runs).slice(0, 200))
  check(await money() === before, 'no payment, bill payment or expense / payroll entry was created', `${before} → ${await money()}`)
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
} finally {
  await browser.close()
  if (stack) {
    const serverErrors = stack.logs.next.split('\n').filter((l) => /Error|⨯/.test(l) && !/NEXT_REDIRECT|NEXT_NOT_FOUND/.test(l))
    check(serverErrors.length === 0, 'no server errors in the Next.js log', serverErrors.slice(0, 5).join(' | '))
    check(!stack.logs.next.includes(RESEND_KEY) && !stack.logs.next.includes(CRON_SECRET), 'no key or secret appears in the server log')
    await stack.stop()
  }
  resend.close()
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
