#!/usr/bin/env node
/**
 * Conversational voice of the assistant in the browser, LOCAL stack only (drafts 0046 + 0047 applied). The
 * microphone (SpeechRecognition) and the voice (speechSynthesis) are replaced by in-page doubles the test drives;
 * everything else is the real app (chat, stream, router, tools, database) with the local Messages-API double.
 * It checks that:
 *   - the hands-free loop works: listen → send → speak the answer → listen again, with a visible indicator;
 *   - the assistant's own voice (echo) does not interrupt it; the user talking over it, or a tap, does;
 *   - a spoken "sí, confírmalo" with an open action card is NOT sent and confirms nothing (tap only);
 *   - it ends by itself after two listens without speech and on "para"; the microphone is released.
 *
 *   npm run build && PSQL=… DB=ba_e2e_voice bash e2e/local-stack/db.sh
 *   psql … -d ba_e2e_voice -f supabase/migrations/0046_assistant_action_kinds.sql -f supabase/migrations/0047_assistant_writes.sql
 *   PGRST_BIN=/path/to/postgrest PG_SOCKET=/sock PG_PORT=5432 DB=ba_e2e_voice node e2e/voice-conversation.auth.e2e.mjs
 */
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { startStack } from './local-stack/stack.mjs'
import { startLlmDouble } from './local-stack/llm-double.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const { chromium } = createRequire(import.meta.url)('playwright')
const PORT = Number(process.env.PORT ?? 3750)
const TEST_KEY = `local-test-double-${randomBytes(6).toString('hex')}`
const SERVER_SECRET = randomBytes(32).toString('base64')
const CO = 'e2000000-0000-4000-8000-000000000001'
const CLIENT = 'e3000000-0000-4000-8000-000000000001'

let passed = 0, failed = 0, last = ''
const check = (cond, label, extra = '') => { if (cond) { passed++; console.log(`PASS: ${label}`) } else { failed++; console.log(`FAIL: ${label}${extra ? ` — ${extra}` : ''} [at ${last}]`) } }

/** In-page doubles of the microphone and the voice (installed before the app's scripts). */
const DOUBLES = () => {
  const v = { recs: [], spoken: [], current: null }
  window.__voice = v
  class FakeRecognition {
    constructor() { this.lang = ''; this.continuous = false; this.interimResults = false; this.active = false; this.aborted = false; v.recs.push(this) }
    start() { this.active = true }
    stop() { if (!this.active) return; this.active = false; setTimeout(() => this.onend?.(), 0) }
    abort() { if (!this.active) return; this.active = false; this.aborted = true; setTimeout(() => this.onend?.(), 0) }
  }
  const live = () => v.recs.filter((r) => r.active).at(-1)
  v.listening = () => v.recs.filter((r) => r.active).length
  v.say = (text, final = true) => { const r = live(); if (!r) return false; r.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: final })] }); return true }
  v.end = () => { const r = live(); if (!r) return false; r.stop(); return true }
  v.finishSpeaking = () => { const u = v.current; v.current = null; u?.onend?.() }
  window.SpeechRecognition = FakeRecognition
  window.webkitSpeechRecognition = FakeRecognition
  class Utterance { constructor(text) { this.text = text; this.lang = '' } }
  window.SpeechSynthesisUtterance = Utterance
  const synth = { speak(u) { v.current = u; v.spoken.push(u.text) }, cancel() { const u = v.current; v.current = null; u?.onerror?.() }, getVoices: () => [] }
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true })
  try { localStorage.setItem('ba-voice-consent-v1', 'yes') } catch { /* asked on screen instead */ }
}

const browser = await chromium.launch()
const consoleErrors = []
let stack = null, double = null

try {
  double = await startLlmDouble({ port: PORT + 3, apiKey: TEST_KEY })
  stack = await startStack({ root, port: PORT, pgrstBin: process.env.PGRST_BIN, pgSocket: process.env.PG_SOCKET, pgPort: process.env.PG_PORT ?? '5432', db: process.env.DB ?? 'ba_e2e_voice',
    nextEnv: { ANTHROPIC_API_KEY: TEST_KEY, ANTHROPIC_BASE_URL: double.url, ASSISTANT_SERVER_KEYS: `ke2e:${SERVER_SECRET}` } })
  const { BASE, PASSWORD, admin } = stack
  const db = async (path) => { const r = await admin(`/${path}`); return r.ok ? r.json() : [] }
  check((await admin('/rpc/assistant_set_server_key', { method: 'POST', body: JSON.stringify({ key: 'ke2e', secret_b64: SERVER_SECRET }) })).status < 300, 'setup: the server key is registered')
  await admin('/assistant_limits?plan=eq.pro', { method: 'PATCH', headers: { prefer: 'return=minimal' }, body: JSON.stringify({ per_minute: 60 }) })

  const ctx = await browser.newContext()
  await ctx.addInitScript(DOUBLES)
  const page = await ctx.newPage()
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(`${page.url().replace(BASE, '')}: ${m.text()}`) })
  page.on('pageerror', (e) => consoleErrors.push(`${page.url().replace(BASE, '')}: ${e.message}`))
  page.on('response', (r) => { if (r.status() >= 500) consoleErrors.push(`HTTP ${r.status()} ${r.url().replace(BASE, '')}`) })
  await page.goto(`${BASE}/login`)
  await page.fill('input[name="email"]', 'owner@e2e.local'); await page.fill('input[name="password"]', PASSWORD)
  await Promise.all([page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 20000 }), page.click('form button[type="submit"]')])
  await page.goto(`${BASE}/dashboard`, { waitUntil: 'networkidle' }); last = '/dashboard'
  await page.getByTestId('assistant-fab').click(); await page.getByTestId('assistant-panel').waitFor(); await page.getByTestId('assistant-chat').waitFor({ timeout: 15000 })

  const v = (fn, ...a) => page.evaluate(([f, args]) => window.__voice[f](...args), [fn, a])
  const phase = async () => (await page.getByTestId('voice-conversation-status').getAttribute('data-phase').catch(() => null)) ?? 'off'
  const waitPhase = (p, timeout = 40000) => page.waitForFunction((want) => (document.querySelector('[data-testid="voice-conversation-status"]')?.getAttribute('data-phase') ?? 'off') === want, p, { timeout }).then(() => true).catch(() => false)
  const userMsgs = () => page.getByTestId('assistant-user-msg').allInnerTexts()
  const spoken = () => page.evaluate(() => window.__voice.spoken.slice())
  async function utter(text) { last = `(voz) ${text}`; await v('say', text, true); await v('end') }

  // ------------------------------------------------------------ the loop
  await page.getByTestId('voice-conversation').click()
  check(await waitPhase('listening', 5000) && await v('listening') === 1 && await page.getByTestId('voice-conversation').getAttribute('aria-pressed') === 'true',
    'start: one tap turns it on; the indicator shows it is listening and one microphone is open')
  await utter('Muéstrame el balance general')
  check(await waitPhase('speaking') && (await userMsgs()).at(-1) === 'Muéstrame el balance general', 'loop: what was heard is sent as the user message', JSON.stringify((await userMsgs()).slice(-1)))
  const answer = (await page.getByTestId('assistant-answer').allInnerTexts()).at(-1) ?? ''
  const said = (await spoken()).at(-1) ?? ''
  check(/Activos/.test(said) && answer.includes(said.slice(0, 20)), 'loop: the answer is read aloud', said.slice(0, 120))
  check(await v('listening') === 1, 'barge-in: while it speaks, one microphone watches for the user talking over it')
  // its own voice coming back through the microphone (echo) does not interrupt
  await v('say', said.split(/\s+/).slice(0, 5).join(' '), false)
  check(await phase() === 'speaking' && (await spoken()).length === 1, 'echo: hearing its own words does not interrupt the answer')
  await v('finishSpeaking')
  check(await waitPhase('listening', 5000) && await v('listening') === 1, 'loop: after the answer it listens again')

  // ------------------------------------------------------------ barge-in by voice
  await utter('¿Cuáles son mis nóminas?')
  await waitPhase('speaking')
  const before = (await userMsgs()).length
  await v('say', 'espera muéstrame el balance general', false)
  check(await waitPhase('listening', 5000), 'barge-in: the user talking over the answer stops the voice and listens')
  await v('say', 'espera muéstrame el balance general', true); await v('end')
  check(await waitPhase('speaking') && (await userMsgs()).length === before + 1 && (await userMsgs()).at(-1) === 'espera muéstrame el balance general',
    'barge-in: what the user said over the answer is sent as the next question', JSON.stringify((await userMsgs()).slice(-2)))

  // ------------------------------------------------------------ barge-in by tap
  await page.getByTestId('voice-conversation-status').click()
  check(await waitPhase('listening', 5000) && await v('listening') === 1, 'tap: tapping the indicator interrupts the answer and listens')

  // ------------------------------------------------------------ never confirms by voice
  await utter(`Cambia el teléfono del cliente ${CLIENT} a 787-555-0142`)
  await waitPhase('speaking'); await v('finishSpeaking'); await waitPhase('listening', 5000)
  const card = page.getByTestId('assistant-action').last()
  check(await card.getAttribute('data-status') === 'proposed', 'a level-3 proposal is open (before / after card)')
  const n = (await userMsgs()).length
  await utter('Sí, confírmalo')
  await page.getByTestId('voice-conversation-notice').waitFor({ timeout: 5000 }).catch(() => {})
  const act = (await db(`assistant_actions?company_id=eq.${CO}&order=created_at.desc&limit=1&select=status`))[0]
  check((await userMsgs()).length === n && /solo se confirman tocando/.test(await page.getByTestId('voice-conversation-notice').innerText().catch(() => '')) && act?.status === 'proposed'
    && (await db(`clients?id=eq.${CLIENT}&select=phone`))[0]?.phone !== '787-555-0142' && await phase() === 'listening',
  'voice "sí, confírmalo": not sent, nothing confirmed, the user is told to tap Confirm on screen; it keeps listening', `${act?.status}`)

  // ------------------------------------------------------------ ends by itself; "para"
  await v('end'); await waitPhase('listening', 5000)
  await v('end')
  check(await waitPhase('off', 5000) && await v('listening') === 0 && /no se detectó voz/.test(await page.getByTestId('voice-conversation-notice').innerText().catch(() => '')),
    'silence: after two listens without speech it ends by itself and the microphone is released')
  await page.getByTestId('voice-conversation').click(); await waitPhase('listening', 5000)
  await utter('Para')
  check(await waitPhase('off', 5000) && await v('listening') === 0, '"Para" ends the conversation and releases the microphone')
  await page.getByTestId('voice-conversation').click(); await waitPhase('listening', 5000)
  await page.getByTestId('voice-conversation-end').click()
  check(await waitPhase('off', 5000) && await v('listening') === 0, 'the End button turns it off and releases the microphone')
  await ctx.close()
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
  if (double) await double.close()
  check(consoleErrors.length === 0, 'no browser console errors or 5xx responses', consoleErrors.slice(0, 5).join(' | '))
}
console.log(`\nResult: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
