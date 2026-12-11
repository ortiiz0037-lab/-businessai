#!/usr/bin/env node
/**
 * Scheduler controls (/settings/automation, drafts 0048 + 0050), LOCAL stack only. It checks that:
 *   - a member gets "no access"; the owner sees the server configuration (presence only, never a value), the three
 *     company jobs (ON by default) and the run history;
 *   - pausing a job from the page is saved and logged; "run now" then skips it (paused) and leaves the past-due
 *     invoice as is; a second "run now" within 5 minutes is refused with a clear message;
 *   - after resuming (and 5 minutes later), "run now" marks the past-due invoice overdue, nothing else;
 *   - the automatic pass (/api/cron/run) reports the new job; no payment or ledger entry other than invoices is created;
 *   - no console or server errors.
 *
 *   npm run build && PSQL=… DB=ba_e2e_ctl bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_ctl -f supabase/migrations/0048_scheduler.sql -f supabase/migrations/0050_scheduler_controls.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_ctl node e2e/scheduler-controls.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3950)
const CRON_SECRET = randomBytes(32).toString('hex')
const CO = 'e2000000-0000-4000-8000-000000000001'
const OVERDUE = 'e4000000-0000-4000-8000-000000000001'   // seed invoice, issued, due 30 days ago

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_ctl',
    serviceRole: true, nextEnv: { CRON_SECRET } })
  const { BASE, PASSWORD, admin, count } = stack
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  const status = async () => (await db(`documents?id=eq.${OVERDUE}&select=status`))[0]?.status
  const ledger = () => count('journal_entries', 'source=neq.invoice')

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
  const open = async (page) => { await page.goto(`${BASE}/settings/automation`, { waitUntil: 'networkidle' }) }
  // a server action answers with a soft navigation: wait until the URL or the page content actually changes
  const snap = (page) => page.evaluate(() => location.href + '|' + (document.querySelector('main')?.innerText ?? ''))
  const submit = async (page, testid) => {
    const before = await snap(page)
    await page.getByTestId(testid).click()
    await page.waitForFunction((b) => location.href + '|' + (document.querySelector('main')?.innerText ?? '') !== b, before, { timeout: 20000 }).catch(() => {})
    await page.waitForLoadState('networkidle')
  }

  last = 'setup'
  check(await status() === 'sent', 'setup: the seed invoice is issued and 30 days past due', await status())
  const ledgerBefore = await ledger(), paymentsBefore = await count('payments')

  // ------------------------------------------------------------ member: no access
  last = 'member'
  const m = await session('member@e2e.local')
  await open(m.page)
  check(/Sin acceso/.test(await m.page.locator('main').innerText()) && await m.page.getByTestId('automation-jobs').count() === 0, 'member: "no access", no controls')
  await m.ctx.close()

  // ------------------------------------------------------------ owner
  last = 'owner'
  const o = await session('owner@e2e.local')
  await open(o.page)
  const ready = await o.page.getByTestId('automation-readiness').innerText()
  check(/CRON_SECRET\)?: ?Configurado/.test(ready.replace(/\n/g, ' ')) && !ready.includes(CRON_SECRET) && /Proveedor de correo: ?Falta/.test(ready.replace(/\n/g, ' ')),
    'owner: server configuration shows presence only (scheduler key configured, e-mail missing; no value shown)', ready.replace(/\n/g, ' ').slice(0, 300))
  const jobs = o.page.getByTestId('automation-job')
  check(await jobs.count() === 3 && (await jobs.evaluateAll((els) => els.every((e) => e.dataset.enabled === 'true'))), 'owner: three company jobs, all ON by default')

  await submit(o.page, 'automation-toggle-invoices_overdue')
  check(/Tarea en pausa/.test(await o.page.locator('main').innerText()) && await o.page.locator('[data-job="invoices_overdue"]').getAttribute('data-enabled') === 'false',
    'pause: the page confirms and shows the job paused')
  const pauseRow = await db(`scheduler_runs?company_id=eq.${CO}&result->>setting=eq.paused&select=actor,trigger`)
  check(pauseRow.length === 1 && pauseRow[0].trigger === 'manual' && !!pauseRow[0].actor, 'pause: logged with who did it')

  await submit(o.page, 'automation-run-now')
  const ran = await o.page.locator('main').innerText()
  check(/Tareas ejecutadas/.test(ran) && /Facturas vencidas — En pausa/.test(ran) && await status() === 'sent', 'run now: the paused job is skipped; the invoice stays as is', ran.slice(0, 300))
  await submit(o.page, 'automation-run-now')
  check(/menos de 5 minutos/.test(await o.page.locator('main').innerText()), 'run now again within 5 minutes: refused with a clear message')

  await submit(o.page, 'automation-toggle-invoices_overdue')
  check(await o.page.locator('[data-job="invoices_overdue"]').getAttribute('data-enabled') === 'true', 'resume: the job is ON again')
  await admin(`/scheduler_runs?company_id=eq.${CO}`, { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ created_at: new Date(Date.now() - 6 * 60_000).toISOString() }) })
  await submit(o.page, 'automation-run-now')
  const ran2 = await o.page.locator('main').innerText()
  check(/Facturas vencidas — Completado \(\d+\)/.test(ran2) && await status() === 'overdue', 'run now (5 minutes later): the past-due invoice is marked overdue', ran2.slice(0, 300))
  check(await o.page.getByTestId('automation-run').count() >= 4, 'history lists the runs and the pause / resume')

  // ------------------------------------------------------------ integrations readiness (presence only)
  last = '/settings/integrations'
  await o.page.goto(`${BASE}/settings/integrations`, { waitUntil: 'networkidle' })
  const state = (id) => o.page.locator(`[data-testid="integration"][data-id="${id}"]`).getAttribute('data-state')
  const listText = await o.page.getByTestId('integrations-list').innerText()
  check(await state('scheduler') === 'configured' && await state('resend') === 'missing' && await state('stripe') === 'missing' && /RESEND_API_KEY, EMAIL_FROM/.test(listText) && !listText.includes(CRON_SECRET),
    'integrations: the scheduler key is configured (not verified), e-mail and Stripe missing with the variable names; no value shown')
  const mi = await session('member@e2e.local')
  await mi.page.goto(`${BASE}/settings/integrations`, { waitUntil: 'networkidle' })
  check(await mi.page.getByTestId('integrations-list').count() === 0, 'integrations: a member gets no access')
  await mi.ctx.close()

  // ------------------------------------------------------------ the automatic pass
  last = 'cron'
  const r = await fetch(`${BASE}/api/cron/run`, { headers: { authorization: `Bearer ${CRON_SECRET}` } })
  const out = await r.json().catch(() => null)
  check(r.status === 200 && out?.jobs?.some((j) => j.job === 'invoices_overdue'), 'the automatic pass reports the overdue-invoices job', JSON.stringify(out?.jobs))
  await open(o.page)
  check(!/ninguna registrada/.test(await o.page.getByTestId('automation-last-pass').innerText()), 'the page shows the last automatic pass')
  await o.ctx.close()

  check(await ledger() === ledgerBefore && await count('payments') === paymentsBefore, 'no payment and no ledger entry (other than invoices) was created')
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
