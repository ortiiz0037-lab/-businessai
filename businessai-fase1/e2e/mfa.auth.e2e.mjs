#!/usr/bin/env node
/**
 * Two-step verification (TOTP, draft 0052), LOCAL stack only: the local auth stand-in implements Supabase Auth's
 * MFA endpoints with real RFC 6238 codes and keeps the factors in auth.mfa_factors, so the database rule applies.
 * It checks that:
 *   - the owner turns it on from My account (secret shown once; a wrong code is refused; the right one activates it);
 *   - the next sign-in stops at the code step: every page redirects there, the API answers 401, and a password-only
 *     token reads NO company data straight from the database API (stolen-password case);
 *   - a wrong code is refused; the right code opens the app with the data;
 *   - a member without a factor signs in as before;
 *   - turning it off needs the confirmation; afterwards the sign-in is password-only again;
 *   - lost device: the support script (scripts/ops/mfa-reset.mjs) lists the factors in a dry run, refuses a wrong
 *     confirmation or a non-service key, removes only that user's factors, and the user signs in with the password;
 *   - no console or server errors.
 *
 *   npm run build && PSQL=… DB=ba_e2e_mfa bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_mfa -f supabase/migrations/0052_mfa.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_mfa node e2e/mfa.auth.e2e.mjs
 */
import { createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 4030)
const CO = 'e2000000-0000-4000-8000-000000000001'

// RFC 6238 (SHA-1, 30 s, 6 digits) — what an authenticator app computes from the key shown on screen
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function totp(secret, at = Date.now()) {
  let bits = ''; for (const c of secret) bits += B32.indexOf(c).toString(2).padStart(5, '0')
  const key = []; for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2))
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)))
  const h = createHmac('sha1', Buffer.from(key)).update(counter).digest(), o = h[h.length - 1] & 0xf
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const wrong = (code) => String((Number(code) + 500_000) % 1_000_000).padStart(6, '0')

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }
const browser = await chromium.launch()
const consoleErrors = []
let stack = null

try {
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_mfa' })
  const { BASE, PASSWORD, api } = stack

  async function login(email) {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${m.text()}`) })
    page.on('pageerror', (e) => consoleErrors.push(`${email} ${page.url().replace(BASE, '')}: ${e.message}`))
    page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`${email} HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
    await page.goto(`${BASE}/login?next=/clients`)
    await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
    await Promise.all([page.waitForURL((u) => u.pathname !== '/login', { timeout: 20000 }), page.click('form button[type="submit"]')])
    await page.waitForLoadState('networkidle')
    return { ctx, page }
  }
  const path = (page) => new URL(page.url()).pathname
  const typeCode = async (page, code) => {
    await page.getByTestId('mfa-login-code').fill(code)
    await Promise.all([page.waitForResponse((r) => r.request().method() === 'POST', { timeout: 20000 }).catch(() => {}), page.getByTestId('mfa-login-submit').click()])
    await page.waitForLoadState('networkidle'); await page.waitForTimeout(300)
  }

  // ------------------------------------------------------------ the owner turns it on
  last = 'enrol'
  // a session opened on another device BEFORE MFA is turned on (its cookie carries no factor)
  const old = await login('owner@e2e.local')
  const a = await login('owner@e2e.local')
  check(path(a.page) === '/clients', 'before: the owner signs in with the password only')
  await a.page.goto(`${BASE}/settings/account`, { waitUntil: 'networkidle' })
  check(await a.page.getByTestId('account-mfa').getAttribute('data-enabled') === 'false', 'My account: two-step verification is off')
  await a.page.getByTestId('mfa-enroll-begin').click()
  await a.page.getByTestId('mfa-secret').waitFor({ timeout: 20000 })
  const secret = (await a.page.getByTestId('mfa-secret').innerText()).trim()
  check(/^[A-Z2-7]{32}$/.test(secret), 'setup: the key is shown (for the authenticator app)')
  await a.page.getByTestId('mfa-enroll-code').fill(wrong(totp(secret)))
  await a.page.getByTestId('mfa-enroll-confirm').click()
  await a.page.getByTestId('mfa-enroll-error').waitFor({ timeout: 20000 }).catch(() => {})
  check(await a.page.getByTestId('mfa-enroll-error').count() === 1, 'setup: a wrong code is refused')
  await a.page.getByTestId('mfa-enroll-code').fill(totp(secret))
  await a.page.getByTestId('mfa-enroll-confirm').click()
  await a.page.waitForFunction(() => document.querySelector('[data-testid="mfa-enabled"]') || document.querySelector('[data-testid="account-mfa"]')?.getAttribute('data-enabled') === 'true', null, { timeout: 20000 }).catch(() => {})
  check(await a.page.getByTestId('mfa-enabled').count() === 1 || await a.page.getByTestId('account-mfa').getAttribute('data-enabled') === 'true', 'setup: the right code turns it on')
  await a.page.goto(`${BASE}/clients`, { waitUntil: 'networkidle' })
  check(path(a.page) === '/clients' && /Cliente Uno/.test(await a.page.locator('main').innerText()), 'the session that verified the code keeps working (aal2)')
  await a.ctx.close()

  // ------------------------------------------------------------ the older session on the other device
  last = 'stale session'
  await old.page.goto(`${BASE}/clients`, { waitUntil: 'networkidle' })
  check(path(old.page) === '/login/mfa', 'a session opened before MFA was turned on is sent to the code step', old.page.url())
  await typeCode(old.page, totp(secret))
  await old.page.goto(`${BASE}/clients`, { waitUntil: 'networkidle' })
  check(path(old.page) === '/clients' && /Cliente Uno/.test(await old.page.locator('main').innerText()), '… and after the code it works again')
  await old.ctx.close()

  // ------------------------------------------------------------ the next sign-in
  last = 'sign-in'
  const b = await login('owner@e2e.local')
  check(path(b.page) === '/login/mfa', 'sign-in: after the password, the code step', b.page.url())
  await b.page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' })
  check(path(b.page) === '/login/mfa', 'without the code, app pages redirect to the code step')
  const apiRes = await b.page.request.get(`${BASE}/api/clients/export`, { maxRedirects: 0 })
  check(apiRes.status() === 401, 'without the code, the app API answers 401', String(apiRes.status()))
  const raw = await (await api('owner@e2e.local', `/rest/v1/clients?company_id=eq.${CO}&select=id`)).json()
  const memb = await (await api('owner@e2e.local', `/rest/v1/rpc/has_permission`, { method: 'POST', body: JSON.stringify({ target: CO, permission: 'clients.view' }) })).json()
  check(Array.isArray(raw) && raw.length === 0 && memb === false, 'stolen-password case: a password-only token reads no company data straight from the database API', JSON.stringify(raw).slice(0, 80))
  const own = await (await api('owner@e2e.local', `/rest/v1/rpc/transfer_ownership`, { method: 'POST', body: JSON.stringify({ target: CO, new_owner: 'e1000000-0000-4000-8000-000000000002' }) })).json()
  const del = await (await api('owner@e2e.local', `/rest/v1/rpc/account_deletion_request`, { method: 'POST', body: JSON.stringify({ p_reason: 'x' }) })).json()
  check(/MFA_REQUIRED/.test(own?.message ?? '') && /MFA_REQUIRED/.test(del?.message ?? ''), 'stolen-password case: account functions (ownership transfer, account deletion) refuse a password-only token', `${own?.message} / ${del?.message}`)
  await typeCode(b.page, wrong(totp(secret)))
  check(path(b.page) === '/login/mfa' && await b.page.getByTestId('mfa-login-error').count() === 1, 'a wrong code is refused')
  await typeCode(b.page, totp(secret))
  check(path(b.page) === '/dashboard', 'the right code continues to the page the user was going to (the last one asked: /dashboard)', b.page.url())
  await b.page.goto(`${BASE}/clients`, { waitUntil: 'networkidle' })
  check(path(b.page) === '/clients' && /Cliente Uno/.test(await b.page.locator('main').innerText()), 'and the company data is there')

  // ------------------------------------------------------------ a member without a factor
  last = 'member'
  const m = await login('member@e2e.local')
  check(path(m.page) === '/clients', 'a member without a factor signs in as before')
  await m.ctx.close()

  // ------------------------------------------------------------ turning it off
  last = 'disable'
  await b.page.goto(`${BASE}/settings/account`, { waitUntil: 'networkidle' })
  check(await b.page.getByTestId('account-mfa').getAttribute('data-enabled') === 'true', 'My account: shows it on')
  await Promise.all([b.page.waitForURL(/mfa=confirm/, { timeout: 20000 }).catch(() => {}), b.page.getByTestId('mfa-disable').click()])
  check(await b.page.getByTestId('account-mfa').getAttribute('data-enabled') === 'true' && /mfa=confirm/.test(b.page.url()), 'turning it off without the confirmation is refused')
  await b.page.getByTestId('mfa-disable-confirm').check()
  await Promise.all([b.page.waitForURL(/mfa=disabled/, { timeout: 20000 }).catch(() => {}), b.page.getByTestId('mfa-disable').click()])
  await b.page.waitForLoadState('networkidle')
  check(await b.page.getByTestId('account-mfa').getAttribute('data-enabled') === 'false', 'with the confirmation it is turned off')
  await b.ctx.close()
  const c = await login('owner@e2e.local')
  check(path(c.page) === '/clients', 'afterwards the sign-in is password-only again')
  const raw2 = await (await api('owner@e2e.local', `/rest/v1/clients?company_id=eq.${CO}&select=id`)).json()
  check(Array.isArray(raw2) && raw2.length > 0, 'and the database answers the password-only session again')
  await c.ctx.close()

  // ------------------------------------------------------------ lost device: support removes the factor
  last = 'lost-device'
  const sql = (q) => execFileSync('psql', ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-h', process.env.PG_SOCKET, '-p', process.env.PG_PORT ?? '5432', '-U', 'postgres', '-d', process.env.DB ?? 'ba_e2e_mfa', '-c', q], { encoding: 'utf8' }).trim()
  const ADMIN = 'e1000000-0000-4000-8000-000000000002', MEMBER = 'e1000000-0000-4000-8000-000000000003'
  sql(`insert into auth.mfa_factors (user_id, friendly_name, status) values ('${ADMIN}', 'Teléfono perdido', 'verified'), ('${MEMBER}', 'Teléfono', 'verified')`)
  const lost = await login('admin@e2e.local')
  check(path(lost.page) === '/login/mfa', 'lost device: the admin with a factor is stopped at the code step', lost.page.url())
  await lost.ctx.close()
  const { mfaReset } = await import('../scripts/ops/mfa-reset.mjs')
  const env = { SUPABASE_URL: stack.STUB_URL, SUPABASE_SERVICE_ROLE_KEY: stack.serviceKey(), OPERATOR: 'soporte-e2e' }
  const run = async (args, e = env) => { const out = []; const code = await mfaReset(args, e, { log: (l) => out.push(l) }); return { code, out: out.join('\n') } }
  let r = await run(['--email', 'admin@e2e.local', '--ticket', 'SUP-1'])
  check(r.code === 0 && /1 factor\(s\)/.test(r.out) && /Teléfono perdido" verified/.test(r.out) && /DRY RUN/.test(r.out) && /a\*\*\*@e2e\.local/.test(r.out) && !/admin@e2e/.test(r.out)
    && sql(`select count(*) from auth.mfa_factors where user_id = '${ADMIN}'`) === '1', 'support script, dry run: lists the factor (masked e-mail) and changes nothing', r.out)
  r = await run(['--user-id', ADMIN, '--ticket', 'SUP-1', '--apply', '--confirm', 'wrong1'])
  check(r.code === 2 && /does not match/.test(r.out) && sql(`select count(*) from auth.mfa_factors where user_id = '${ADMIN}'`) === '1', 'support script: a wrong confirmation removes nothing', r.out)
  r = await run(['--user-id', ADMIN, '--ticket', 'SUP-1', '--apply', '--confirm', ADMIN.slice(-6)], { ...env, SUPABASE_SERVICE_ROLE_KEY: stack.tokenFor('admin@e2e.local') })
  check(r.code === 1 && /HTTP 401/.test(r.out) && sql(`select count(*) from auth.mfa_factors where user_id = '${ADMIN}'`) === '1', 'support script: with a user token instead of the service-role key the Auth admin API refuses it', r.out)
  r = await run(['--user-id', ADMIN, '--ticket', 'SUP-1', '--apply', '--confirm', ADMIN.slice(-6)])
  check(r.code === 0 && new RegExp(`SUPPORT-LOG ticket=SUP-1 at=\\S+ operator=soporte-e2e user=${ADMIN} removed=1 remaining=0`).test(r.out)
    && sql(`select count(*) from auth.mfa_factors where user_id = '${ADMIN}'`) === '0' && sql(`select count(*) from auth.mfa_factors where user_id = '${MEMBER}'`) === '1',
    'support script, applied: removes only that user\'s factor and prints the support-log line', r.out)
  const back = await login('admin@e2e.local')
  check(path(back.page) === '/clients', 'after support removed the factor the admin signs in with the password and can turn MFA on again', back.page.url())
  await back.ctx.close()
  sql(`delete from auth.mfa_factors where user_id = '${MEMBER}'`)
} catch (e) {
  failed++
  console.log(`FAIL: unexpected error — ${e?.stack ?? e} [at ${last}]`)
} finally {
  await browser.close()
  if (stack) {
    const serverErrors = stack.logs.next.split('\n').filter((l) => /Error|⨯/.test(l) && !/NEXT_REDIRECT|NEXT_NOT_FOUND/.test(l))
    check(serverErrors.length === 0, 'no server errors in the Next.js log', serverErrors.slice(0, 5).join(' | '))
    if (/auth-stub: unhandled|Error/.test(stack.logs.stub)) console.log('stub log:', stack.logs.stub.slice(0, 800))
    await stack.stop()
  }
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
