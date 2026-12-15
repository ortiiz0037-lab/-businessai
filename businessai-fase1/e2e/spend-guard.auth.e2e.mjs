#!/usr/bin/env node
/**
 * The Preview AI SPEND GUARD (migration 0054, src/lib/intelligence/spend-guard.ts) through the REAL app on the
 * LOCAL stack: `next start` with VERCEL_ENV=preview, a service-role key of this run only, and the provider at the
 * local Messages-API TEST DOUBLE (e2e/local-stack/llm-double.mjs). No external service, no key, no cost.
 *
 *   npm run build && PSQL=… DB=ba_e2e_sg bash e2e/local-stack/db.sh
 *   then, on that database: the Staging marker, 0054, ba_private.ai_spend_allow_models(Haiku, Sonnet, Opus)
 *   [PSQL=…] PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_sg node e2e/spend-guard.auth.e2e.mjs
 *
 * Shows: every assistant call of the app reserves and is logged (company, user, turn, model, cost, tokens, result);
 * a model that is not approved and an exhausted budget are refused BEFORE anything is sent to the provider, with a
 * clear message; without the service role the assistant stays closed in the Preview.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3460)
const DB = process.env.DB ?? 'ba_e2e_sg'
// the suite reads / adjusts the guard's ledger directly (local database only); in CI: the job's local socket
if (!process.env.PSQL && process.env.PG_SOCKET?.startsWith('/')) process.env.PSQL = `psql -h ${process.env.PG_SOCKET} -p ${process.env.PG_PORT ?? 5432} -U postgres`
if (!process.env.PSQL || /supabase\.co|pooler\.supabase/.test(process.env.PSQL)) { console.error('Set PSQL to a LOCAL psql command'); process.exit(2) }
const base = { root, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: DB }
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'
const OWNER = 'e1000000-0000-4000-8000-000000000001'
const sql = (q) => execFileSync('bash', ['-c', `${process.env.PSQL} -X -q -tA -v ON_ERROR_STOP=1 -d ${DB} -c "$Q"`], { env: { ...process.env, Q: q } }).toString().trim()

let passed = 0, failed = 0
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''}`) } }
const browser = await chromium.launch()
let stack = null, double = null

async function login(BASE, PASSWORD, email) {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto(`${BASE}/login`)
  await page.fill('input[name="email"]', email); await page.fill('input[name="password"]', PASSWORD)
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
  return { ctx, page }
}
/** one assistant turn through the app's own stream route (same origin, the user's session cookie) */
async function ask(page, text) {
  const raw = await page.evaluate(async (t) => {
    const r = await fetch('/api/assistant/stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conversationId: null, text: t, screen: '/receivables' }) })
    return r.text()
  }, text)
  const events = raw.split('\n').filter((l) => l.startsWith('data: ')).map((l) => { try { return JSON.parse(l.slice(6)) } catch { return null } }).filter(Boolean)
  return { events, final: events.find((e) => e.type === 'final') ?? null, error: events.find((e) => e.type === 'error') ?? null }
}
const ledger = () => sql("select coalesce(string_agg(concat_ws('|', status, outcome, model_requested), ',' order by id), '') from ba_private.ai_spend_calls")

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  const env = { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ksg:${SERVER_SECRET}`, VERCEL_ENV: 'preview', APP_ENV: 'staging' }

  console.log('== A) Preview WITHOUT the service role: the assistant stays closed')
  stack = await startStack({ ...base, port: PORT, nextEnv: env })
  {
    const { BASE, PASSWORD } = stack
    const { ctx, page } = await login(BASE, PASSWORD, 'owner@e2e.local')
    const r = await ask(page, '¿Cuánto me deben los clientes?')
    check(r.error?.error === 'not_configured' && r.error?.reason === 'spend_guard_unavailable', 'A: not configured (spend_guard_unavailable): nothing reaches the provider', JSON.stringify(r.error))
    check(double.log.length === 0, 'A: the provider double received nothing')
    await ctx.close()
  }
  await stack.stop(); stack = null

  console.log('== B) Preview WITH the guard (service role of this run)')
  stack = await startStack({ ...base, port: PORT + 10, serviceRole: true, nextEnv: env })
  const { BASE, PASSWORD, admin } = stack
  const reg = await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ksg', secret_b64: SERVER_SECRET }) })
  check(reg.status < 300, 'B: setup — the server signing key is registered', String(reg.status))
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })
  check(sql('select concat_ws(\',\', spent_nanos, reserved_nanos, calls) from public.ai_spend_status()') === '0,0,0', 'B: the guard starts with nothing spent, nothing reserved, no call')
  const { page } = await login(BASE, PASSWORD, 'owner@e2e.local')

  const r1 = await ask(page, '¿Cuánto me deben los clientes?')
  const counted = double.counts.length
  check(!!r1.final && !r1.error && r1.final.status !== 'error', 'B: an assistant turn works through the guard', JSON.stringify(r1.error ?? r1.final?.status))
  const rows = sql("select concat_ws('|', status, outcome, model_requested, model_served, company_id, user_id is not null, turn_id is not null, cost_nanos > 0, cost_nanos <= reserved_nanos, input_tokens > 0, request_id like 'msg_double_%') from ba_private.ai_spend_calls order by id").split('\n')
  check(rows.length >= 1 && rows.every((x) => /^settled\|ok\|claude-[a-z0-9-]+\|claude-[a-z0-9-]+\|/.test(x) && x.endsWith(`|${CO}|t|t|t|t|t|t`)),
    'B: every provider call of the turn was reserved first, then settled with model, company, user, turn, cost ≤ reservation, tokens and request id', rows.join(' ; '))
  check(counted >= rows.length, 'B: the exact input size was counted before each call (count_tokens)', `${counted} counts / ${rows.length} calls`)
  check(sql("select count(*) from ba_private.ai_spend_calls where user_id <> '" + OWNER + "'") === '0', 'B: the ledger records the signed-in user')
  check(sql('select reserved_nanos from public.ai_spend_status()') === '0', 'B: nothing left reserved after the turn')

  // a model that is not approved: only Haiku approved, the question routes to Opus → refused, nothing sent
  check(sql('select string_agg(distinct model_requested, \',\') from ba_private.ai_spend_calls') === 'claude-opus-5-5', 'B: (this question is routed to Opus)')
  sql("update ba_private.ai_spend_state set allowed_models = '{claude-haiku-5-5}'")
  const sentBefore = double.log.filter((x) => 'max_tokens' in (x.body ?? {})).length
  const countsBefore = double.counts.length
  const r2 = await ask(page, '¿Cuánto me deben los clientes?')
  const shown2 = r2.final?.messages?.at(-1)?.content ?? JSON.stringify(r2.error)
  check(/no está aprobado/.test(shown2), 'B: a model that is not approved: clear message, the turn ends', shown2.slice(0, 160))
  check(double.log.filter((x) => 'max_tokens' in (x.body ?? {})).length === sentBefore, 'B: a model that is not approved: no message was sent to the provider')
  check(double.counts.length === countsBefore, 'B: a model that is not approved: not even the free token count reached the provider (decided by the database first)', `${double.counts.length - countsBefore} counts`)
  check(/refused\|model_not_allowed\|claude-/.test(ledger()), 'B: the refusal is logged (model_not_allowed)')

  // the budget exhausted: spending recorded up to just below the cap → the next call does not fit → refused, nothing sent
  sql("update ba_private.ai_spend_state set allowed_models = '{claude-haiku-5-5,claude-sonnet-5-5,claude-opus-5-5}'")
  sql(`insert into ba_private.ai_spend_calls (company_id, user_id, turn_id, model_requested, model_served, reserved_nanos, cost_nanos, status, outcome, settled_at)
       select '${CO}', '${OWNER}', gen_random_uuid(), 'claude-opus-5-5', 'claude-opus-5-5', 4499000000 - spent_nanos, 4499000000 - spent_nanos, 'settled', 'ok', now() from public.ai_spend_status()`)
  const sentBefore3 = double.log.filter((x) => 'max_tokens' in (x.body ?? {})).length
  const r3 = await ask(page, '¿Cuánto me deben los clientes?')
  const shown3 = r3.final?.messages?.at(-1)?.content ?? JSON.stringify(r3.error)
  check(/presupuesto de IA/.test(shown3), 'B: budget exhausted: clear message, the turn ends', shown3.slice(0, 160))
  check(double.log.filter((x) => 'max_tokens' in (x.body ?? {})).length === sentBefore3, 'B: budget exhausted: no message was sent to the provider')
  const st = sql("select concat_ws(',', spent_nanos <= cap_nanos, reserved_nanos, spent_nanos + reserved_nanos <= 4500000000) from public.ai_spend_status()")
  check(st === 't,0,t', 'B: never above US$4.50 (spent + reserved ≤ cap)', st)
  check(/refused\|budget_exceeded\|claude-/.test(ledger()), 'B: the refusal is logged (budget_exceeded)')

  // no user can reach the guard's functions through the REST API
  const ur = await stack.api('owner@e2e.local', '/rest/v1/rpc/ai_spend_reserve', { method: 'POST', body: JSON.stringify({ p_company: CO, p_user: OWNER, p_turn: CO, p_model: 'claude-opus-5-5', p_reserve_nanos: 1 }) })
  check(ur.status >= 400, 'B: a signed-in user cannot call ai_spend_reserve (service role only)', String(ur.status))
} catch (e) {
  failed++; console.log(`FAIL: unexpected error — ${e?.stack ?? e}`)
  if (stack) console.log(String(stack.logs?.next ?? '').slice(-3000))
} finally {
  await browser.close()
  if (stack) await stack.stop()
  if (double) await double.close()
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
