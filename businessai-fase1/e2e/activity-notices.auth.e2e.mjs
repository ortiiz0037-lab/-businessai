#!/usr/bin/env node
/**
 * Bell notices (work waiting for the user) and the central activity log (/settings/activity), LOCAL stack only,
 * against real Postgres RLS. It checks that:
 *   - the owner's bell shows the vendor bill waiting for approval and the overdue client invoice, linking to the module;
 *   - a member only sees the notices of queues their role may act on (checked against has_permission);
 *   - the owner of another company sees none of company A's notices or events;
 *   - the activity log merges the modules' audit tables newest first, every row of a module the viewer may read,
 *     none of a module they may not (checked table by table against what RLS returns to that user);
 *   - the module filter works, and viewing changes nothing.
 *
 *   npm run build && PSQL=… DB=ba_e2e_act bash e2e/local-stack/db.sh
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_act node e2e/activity-notices.auth.e2e.mjs
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3850)
const CO = 'e2000000-0000-4000-8000-000000000001'
const VENDOR = 'e5000000-0000-4000-8000-000000000001'
const TABLES = { clients: 'client_events', crm: 'crm_events', documents: 'document_events', studio: 'studio_events', catalog: 'catalog_events',
  inventory: 'inventory_events', pos: 'pos_events', receivables: 'receivables_events', payables: 'payables_events', bank: 'bank_events',
  accounting: 'ledger_events', budgets: 'budget_events', workforce: 'workforce_events', payroll: 'payroll_events', team: 'team_events', assistant: 'assistant_events' }

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }

const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_act' })
  const { BASE, PASSWORD, api, admin, count } = stack
  const rpc = async (who, fn, body) => { const r = await api(who, `/rest/v1/rpc/${fn}`, { method: 'POST', body: JSON.stringify(body) }); return { ok: r.ok, data: await r.json().catch(() => null) } }
  const can = async (who, permission) => (await rpc(who, 'has_permission', { target: CO, permission })).data === true
  /** What RLS lets this user read from a table, for company A. */
  const visible = async (who, table) => { const r = await api(who, `/rest/v1/${table}?company_id=eq.${CO}&select=id&limit=1`); return r.ok ? (await r.json()).length : 0 }

  // ------------------------------------------------------------ data: a vendor bill submitted for approval (owner)
  last = 'setup'
  const cat = (await (await admin(`/expense_categories?company_id=eq.${CO}&select=id&order=name&limit=1`)).json())[0]?.id
  const draft = await rpc('owner@e2e.local', 'bill_save_draft', { target: CO, bill: null, vendor: VENDOR, invoice_number: 'ACT-1', bill_date: new Date().toISOString().slice(0, 10),
    due_date: new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10), description: 'Revisión de actividad', notes: null,
    lines: [{ category_id: cat, amount_cents: '12500', description: 'Servicio' }] })
  const submitted = draft.ok ? await rpc('owner@e2e.local', 'bill_submit', { bill: draft.data }) : { ok: false }
  check(draft.ok && submitted.ok && (await count('bills', `company_id=eq.${CO}&status=eq.pending_approval`)) === 1, 'setup: one vendor bill waits for approval', JSON.stringify(draft.data))
  const eventsBefore = (await Promise.all(Object.values(TABLES).map((t) => count(t)))).join('/')

  const signIn = async (email) => {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('response', (x) => { if (x.status() >= 500) consoleErrors.push(`HTTP ${x.status()} ${x.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    return { ctx, page }
  }
  const bell = async (page) => {
    await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
    const button = page.getByRole('button', { name: /Notificaciones|Notifications/ }).first()
    await button.click()
    const panel = page.getByRole('dialog', { name: /Notificaciones|Notifications/ })
    await panel.waitFor({ timeout: 5000 })
    return { text: await panel.innerText(), links: await panel.locator('a').evaluateAll((as) => as.map((a) => ({ href: a.getAttribute('href'), text: a.textContent ?? '' }))) }
  }
  const activity = async (page, module = '') => {
    await page.goto(`${BASE}/settings/activity${module ? `?module=${module}` : ''}`, { waitUntil: 'networkidle' })
    return page.getByTestId('activity-row').evaluateAll((rs) => rs.map((r) => ({ module: r.getAttribute('data-module'), at: r.querySelector('time')?.getAttribute('datetime') ?? '', text: r.textContent ?? '' })))
  }

  // ------------------------------------------------------------ owner
  last = 'owner bell'
  let s = await signIn('owner@e2e.local')
  let b = await bell(s.page)
  check(/1 factura de suplidor espera su aprobación/.test(b.text) && b.links.some((l) => l.href === '/payables' && /espera su aprobación/.test(l.text)), 'owner: the bell shows the bill waiting for approval, linked to Expenses')
  check(/facturas? de clientes? (está|están) vencidas?/.test(b.text) && b.links.some((l) => l.href === '/receivables' && /vencid/.test(l.text)), 'owner: … and the overdue client invoice, linked to Receivables')

  last = 'owner activity'
  let rows = await activity(s.page)
  check(rows.length > 0 && rows.every((r, i) => i === 0 || rows[i - 1].at >= r.at), 'owner: the activity log lists events newest first', String(rows.length))
  const ownerModules = new Set(rows.map((r) => r.module))
  check(ownerModules.has('payables') && ownerModules.has('documents'), 'owner: it merges several modules (expenses, documents…)', [...ownerModules].join(','))
  check(rows.some((r) => r.module === 'payables' && /submitted|submit/.test(r.text)), 'owner: the bill just submitted appears in the log')
  rows = await activity(s.page, 'payables')
  check(rows.length > 0 && rows.every((r) => r.module === 'payables'), 'the module filter shows only that module')
  await s.ctx.close()

  // ------------------------------------------------------------ member
  last = 'member'
  // bill_approve's own rules: the permission, a bill the member can see, within the role's limit (-1 = forbidden)
  const memberLimit = (await rpc('member@e2e.local', 'payables_approval_limit', { target: CO })).data
  const memberSees = (await (await api('member@e2e.local', `/rest/v1/bills?company_id=eq.${CO}&status=eq.pending_approval&select=total_cents`)).json().catch(() => []))
  const memberApproves = (await can('member@e2e.local', 'payables.approve')) && memberLimit !== -1
    && memberSees.some((x) => memberLimit === null || Number(x.total_cents) <= Number(memberLimit))
  const memberAR = await can('member@e2e.local', 'receivables.view')
  s = await signIn('member@e2e.local')
  b = await bell(s.page)
  check(/espera su aprobación/.test(b.text) === memberApproves, `member: bill-approval notice only for bills the member can see and approve (any: ${memberApproves}, limit ${memberLimit}, visible ${memberSees.length})`)
  check(/vencid/.test(b.text) === memberAR, `member: overdue notice only with receivables.view (has it: ${memberAR})`)
  rows = await activity(s.page)
  const shown = new Set(rows.map((r) => r.module))
  const leaks = [], hidden = []
  for (const [module, table] of Object.entries(TABLES)) {
    const n = await visible('member@e2e.local', table)
    if (shown.has(module) && n === 0) leaks.push(module)
    if (!shown.has(module) && n > 0 && rows.length < 50) hidden.push(module)
  }
  check(leaks.length === 0, 'member: no module the role cannot read appears in the log (RLS decides)', leaks.join(','))
  check(hidden.length === 0, 'member: every module the role can read appears', hidden.join(','))
  check(!(await visible('member@e2e.local', 'payroll_events')) === !shown.has('payroll'), 'member: payroll events follow payroll.view')
  await s.ctx.close()

  // ------------------------------------------------------------ another company
  last = 'other company'
  s = await signIn('other@e2e.local')
  b = await bell(s.page)
  check(!/espera su aprobación|vencid/.test(b.text), 'another company: none of company A’s notices')
  rows = await activity(s.page)
  const aBill = draft.data
  check(!rows.some((r) => r.text.includes(aBill)) && !rows.some((r) => /Revisión de actividad|ACT-1/.test(r.text)), 'another company: none of company A’s events in its log')
  await s.page.goto(`${BASE}/settings/activity?module=payables&company=${CO}`, { waitUntil: 'networkidle' })
  check(!(await s.page.locator('body').innerText()).includes(aBill), 'a company id in the URL changes nothing (the active membership decides)')
  await s.ctx.close()

  last = 'read-only'
  check((await Promise.all(Object.values(TABLES).map((t) => count(t)))).join('/') === eventsBefore, 'viewing the bell and the log wrote no event')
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
