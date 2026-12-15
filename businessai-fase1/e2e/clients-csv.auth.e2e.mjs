#!/usr/bin/env node
/**
 * Clients CSV export / import (/api/clients/export, /clients/import), LOCAL stack only. It checks that:
 *   - the export downloads only the active company's clients (another company's client is never in it), with a BOM;
 *   - "Check file" saves nothing and reports valid rows, invalid rows and duplicates (in the file and existing ones);
 *   - "Import" creates exactly the valid rows, with the CRM fields; importing the same file again creates nothing;
 *   - a member without clients.create gets "no access" and the action refuses; another company sees none of them;
 *   - no console or server errors.
 *
 *   npm run build && PSQL=… DB=ba_e2e_csv bash e2e/local-stack/db.sh
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_csv node e2e/clients-csv.auth.e2e.mjs
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 4010)
const CO = 'e2000000-0000-4000-8000-000000000001', CO_B = 'e2000000-0000-4000-8000-000000000002'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

const FILE = [
  'Nombre,Correo,Teléfono,Tipo,Etapa,Identificación fiscal,Origen',
  'Ferretería Martí,compras@marti.pr,787-555-0110,empresa,prospecto,66-1234567,Feria',   // 2 new
  'Lucía Vega,lucia@vega.pr,,persona,cliente,,',                                          // 3 new
  'Otro Nombre,uno@e2e.local,,,,,',                                                       // 4 existing client (same e-mail)
  ',sin@nombre.pr,,,,,',                                                                  // 5 invalid: no name
  'Mal Correo,no-es-correo,,,,,',                                                         // 6 invalid e-mail
  'Lucía Vega,,,,,,',                                                                     // 7 duplicate of line 3
  '=CMD(),,,,,,',                                                                         // 8 new (a formula-looking name is just text)
].join('\n') + '\n'

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_csv' })
  const { BASE, PASSWORD, admin, count } = stack
  const clientsA = () => count('clients', `company_id=eq.${CO}`)

  async function session(email) {
    const ctx = await browser.newContext({ acceptDownloads: true })
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
    return { ctx, page }
  }
  const run = async (page, mode) => {
    await page.getByTestId('clients-import-file').setInputFiles({ name: 'clientes.csv', mimeType: 'text/csv', buffer: Buffer.from(FILE) })
    const before = await page.getByTestId('clients-import-result').getAttribute('data-created').catch(() => null)
    const beforeMode = await page.getByTestId('clients-import-result').getAttribute('data-mode').catch(() => null)
    await page.getByTestId(mode === 'import' ? 'clients-import-submit' : 'clients-import-preview').click()
    await page.waitForFunction(([b, bm]) => { const el = document.querySelector('[data-testid="clients-import-result"],[data-testid="clients-import-error"]')
      return !!el && (el.getAttribute('data-created') !== b || el.getAttribute('data-mode') !== bm) }, [before, beforeMode], { timeout: 30000 }).catch(() => {})
    await page.waitForTimeout(300)
    const el = page.getByTestId('clients-import-result')
    return { mode: await el.getAttribute('data-mode'), created: Number(await el.getAttribute('data-created')), valid: Number(await el.getAttribute('data-valid')),
      dups: Number(await el.getAttribute('data-duplicates')), invalid: Number(await el.getAttribute('data-invalid')), text: await el.innerText() }
  }

  // ------------------------------------------------------------ owner: export
  last = 'export'
  const o = await session('owner@e2e.local')
  await o.page.goto(`${BASE}/clients`, { waitUntil: 'networkidle' })
  const [dl] = await Promise.all([o.page.waitForEvent('download'), o.page.getByTestId('clients-export').click()])
  const exported = await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8')
  check(exported.startsWith('﻿Nombre,') && exported.includes('uno@e2e.local') && !exported.includes('otra@e2e.local'),
    'export: a CSV with only this company’s clients (the other company’s client is not in it)', exported.slice(0, 200))
  const anon = await fetch(`${BASE}/api/clients/export`, { redirect: 'manual' })
  check(anon.status === 401 || (anon.status >= 300 && anon.status < 400), 'export without a session is refused', String(anon.status))

  // ------------------------------------------------------------ owner: preview, import, import again
  last = 'preview'
  const n0 = await clientsA(), nB = await count('clients', `company_id=eq.${CO_B}`)
  await o.page.goto(`${BASE}/clients/import`, { waitUntil: 'networkidle' })
  const p = await run(o.page, 'preview')
  check(p.mode === 'preview' && p.valid === 3 && p.created === 0 && p.invalid === 2 && p.dups === 2 && await clientsA() === n0,
    'check file: 3 valid, 2 invalid, 2 duplicates (one existing, one in the file); nothing saved', JSON.stringify(p))
  check(/Línea 4: ya es cliente \(email\)/.test(p.text) && /Línea 7: igual que la línea 3/.test(p.text) && /Línea 5: falta el nombre/.test(p.text), 'check file: problems are listed by line in plain words', p.text.slice(0, 400))

  last = 'import'
  const i1 = await run(o.page, 'import')
  check(i1.mode === 'import' && i1.created === 3 && await clientsA() === n0 + 3, 'import: exactly the 3 valid rows are created', JSON.stringify(i1))
  const marti = (await (await admin(`/clients?company_id=eq.${CO}&name=eq.${encodeURIComponent('Ferretería Martí')}&select=email,phone,kind,lifecycle,tax_id,source,status`)).json())[0]
  check(marti?.kind === 'company' && marti?.lifecycle === 'prospect' && marti?.tax_id === '66-1234567' && marti?.source === 'Feria' && marti?.status === 'active',
    'import: the CRM fields are saved (kind, stage, tax id, source)', JSON.stringify(marti))
  const i2 = await run(o.page, 'import')
  check(i2.created === 0 && i2.dups >= 5 && await clientsA() === n0 + 3, 'importing the same file again creates nothing (all reported as duplicates)', JSON.stringify(i2))
  check(await count('clients', `company_id=eq.${CO_B}`) === nB, 'the other company’s clients are untouched')
  await o.ctx.close()

  // ------------------------------------------------------------ member without clients.create (narrowed role, test only)
  last = 'member'
  await admin(`/role_permissions?role=eq.member&permission_key=eq.clients.create`, { method: 'DELETE' })
  const m = await session('member@e2e.local')
  await m.page.goto(`${BASE}/clients/import`, { waitUntil: 'networkidle' })
  check(await m.page.getByTestId('clients-import-denied').count() === 1 && await m.page.getByTestId('clients-import-form').count() === 0, 'member without clients.create: "no access", no form')
  await m.ctx.close()
  await admin('/role_permissions', { method: 'POST', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ role: 'member', permission_key: 'clients.create' }) })

  // ------------------------------------------------------------ other company
  last = 'other'
  const x = await session('other@e2e.local')
  await x.page.goto(`${BASE}/clients?q=${encodeURIComponent('Ferretería')}`, { waitUntil: 'networkidle' })
  check(!/Ferretería Martí/.test(await x.page.locator('main').innerText()), 'another company does not see the imported clients')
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
