/**
 * The server-side spend guard of the Preview (src/lib/intelligence/spend-guard.ts, migration 0054) against a LOCAL
 * fake of the Anthropic API (no network, no key, no cost) and an in-memory store with the database's semantics
 * (one lock: reservations are serialized). The database itself is tested by supabase/tests/local/138 and the
 * concurrency run (tests/spend-guard-db.test.ts, opt-in).
 */
import http from 'node:http'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { anthropicProvider } from '@/lib/intelligence/adapters/anthropic'
import { GUARD_MAX_INPUT, SpendGuardError, guardedProvider, inputBound, spendGuardApplies, spendGuardRequired, takePermit, takeTicket, worstCaseNanos, type GuardState, type Reservation, type Settlement, type SpendScope, type SpendStore } from '@/lib/intelligence/spend-guard'
import { findModel } from '@/lib/intelligence/registry'
import { callCostNanos } from '@/lib/intelligence/cost'
import { ProviderError, type ModelRequest } from '@/lib/intelligence/types'
import { readAssistantConfig } from '@/lib/assistant/config'

const CAP = 4_500_000_000n
const KEY = 'fake-local-key'

/** In-memory store with the semantics of public.ai_spend_status / ai_spend_reserve / ai_spend_settle (0054). */
function memoryStore(allowed: string[], cap = CAP) {
  type Row = { id: string; scope: SpendScope; model: string; reserved: bigint; cost: bigint | null; status: string; outcome: string | null; served: string | null; usage: Settlement['usage']; requestId: string | null }
  const rows: Row[] = []
  let stopped: string | null = null
  let lock: Promise<void> = Promise.resolve()
  const locked = <T>(f: () => T | Promise<T>) => { const p = lock.then(f); lock = p.then(() => undefined, () => undefined); return p }
  const totals = () => rows.reduce((a, r) => ({ spent: a.spent + (['settled', 'released', 'unsafe', 'expired'].includes(r.status) ? (r.cost ?? 0n) : 0n), held: a.held + (r.status === 'reserved' ? r.reserved : 0n) }), { spent: 0n, held: 0n })
  const store: SpendStore & { rows: Row[]; stopped: () => string | null; totals: typeof totals; allowed: string[]; stops: (why: string) => void } = {
    rows, stopped: () => stopped, totals, allowed, stops: (why) => { stopped = why },
    state: () => locked((): GuardState => { const t = totals(); return { allowedModels: [...allowed], stopped: stopped !== null, remainingNanos: cap - t.spent - t.held } }),
    reserve: (scope, model, nanos) => locked((): Reservation => {
      const id = `call-${rows.length + 1}`
      const t = totals()
      const refuse = (reason: string) => { rows.push({ id, scope, model, reserved: nanos, cost: null, status: 'refused', outcome: reason, served: null, usage: null, requestId: null }); return { callId: id, allowed: false, reason, remainingNanos: cap - t.spent - t.held } }
      if (stopped) return refuse('stopped')
      if (!allowed.includes(model)) return refuse('model_not_allowed')
      if (t.spent + t.held + nanos > cap) return refuse('budget_exceeded')
      rows.push({ id, scope, model, reserved: nanos, cost: null, status: 'reserved', outcome: null, served: null, usage: null, requestId: null })
      return { callId: id, allowed: true, reason: 'ok', remainingNanos: cap - t.spent - t.held - nanos }
    }),
    settle: (callId, s) => locked(() => {
      const r = rows.find((x) => x.id === callId)!
      r.cost = s.costNanos; r.outcome = s.outcome; r.served = s.modelServed; r.usage = s.usage; r.requestId = s.requestId
      r.status = s.costNanos > r.reserved ? 'unsafe' : s.costNanos === 0n ? 'released' : 'settled'
      if (r.status === 'unsafe') stopped = 'cost above reservation'
      return r.status
    }),
  }
  return store
}

type Next = { status?: number; inTokens: number; outTokens: number; served?: string; cutAfterStart?: boolean; delayMs?: number; countAs?: number }
type Fake = { url: string; next: Next; seen: { path: string; body: Record<string, unknown> }[]; close: () => Promise<void> }
async function fakeApi(): Promise<Fake> {
  const f = { seen: [], next: { inTokens: 1000, outTokens: 200 } } as unknown as Fake
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => { raw += d })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      f.seen.push({ path: req.url ?? '', body })
      const err = (status: number, type: string) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type, message: type } })) }
      if (req.headers['x-api-key'] !== KEY && req.headers.authorization !== `Bearer ${KEY}`) return err(401, 'authentication_error')
      if (req.url === '/v1/messages/count_tokens') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: f.next.countAs ?? f.next.inTokens })) }
      const n = f.next
      if (n.status === 400) return err(400, 'invalid_request_error')
      if (n.status === 529) return err(529, 'overloaded_error')
      if (n.status === 401) return err(401, 'authentication_error')
      const model = n.served ?? body.model
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ev = (name: string, data: unknown) => res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      ev('message_start', { type: 'message_start', message: { id: `msg_fake_${f.seen.length}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: n.inTokens, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hola' } })
      if (n.cutAfterStart) { res.destroy(); return }
      const finish = () => {
        ev('content_block_stop', { type: 'content_block_stop', index: 0 })
        ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: n.outTokens } })
        ev('message_stop', { type: 'message_stop' })
        res.end()
      }
      if (n.delayMs) setTimeout(finish, n.delayMs); else finish()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  f.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  f.close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()) })
  return f
}

const scope: SpendScope = { companyId: 'c0000000-0000-4000-8000-000000000001', userId: 'u0000000-0000-4000-8000-000000000001', turnId: 't0000000-0000-4000-8000-000000000001' }
const req = (model: string, maxOutputTokens = 8000): ModelRequest => ({ model, system: 'Eres BusinessAI.', messages: [{ role: 'user', parts: [{ type: 'text', text: '¿Cuánto vendí hoy?' }] }], tools: [], maxOutputTokens })
const opts = () => ({ signal: new AbortController().signal, timeoutMs: 10000 })
const HAIKU = 'claude-haiku-5-5', SONNET = 'claude-sonnet-5-5', OPUS = 'claude-opus-5-5', FABLE = 'claude-fable-5-2'

let api: Fake
beforeAll(async () => { api = await fakeApi() })
afterAll(async () => { await api.close() })
beforeEach(() => { api.seen.length = 0; api.next = { inTokens: 1000, outTokens: 200 } })
const raw = () => anthropicProvider({ apiKey: KEY, baseURL: api.url, testDouble: false, spendGuard: 'required' })
const messageCalls = () => api.seen.filter((s) => s.path === '/v1/messages').length

describe('activation: only the Preview, never Production', () => {
  it('required on Vercel Preview and APP_ENV=staging; off on Vercel Production and locally', () => {
    expect(spendGuardRequired({ VERCEL_ENV: 'preview' })).toBe(true)
    expect(spendGuardRequired({ VERCEL_ENV: 'preview', APP_ENV: 'production' })).toBe(true)
    expect(spendGuardRequired({ APP_ENV: 'staging' })).toBe(true)
    expect(spendGuardRequired({ VERCEL_ENV: 'production', APP_ENV: 'production' })).toBe(false)
    expect(spendGuardRequired({ VERCEL_ENV: 'production', APP_ENV: 'staging' })).toBe(false)
    expect(spendGuardRequired({ APP_ENV: 'production' })).toBe(false)
    expect(spendGuardRequired({})).toBe(false)
    // the loopback test double is exempt locally, never on Vercel Preview
    expect(spendGuardApplies({ APP_ENV: 'staging' }, true)).toBe(false)
    expect(spendGuardApplies({ VERCEL_ENV: 'preview' }, true)).toBe(true)
  })

  const base = { ANTHROPIC_API_KEY: 'k', ASSISTANT_SERVER_KEYS: `k1:${Buffer.alloc(32, 7).toString('base64')}` }
  it('the assistant config: the guard is on in the Preview and needs the service role; Production unchanged', () => {
    expect(readAssistantConfig({ ...base, VERCEL_ENV: 'preview', APP_ENV: 'staging' })).toEqual({ configured: false, reason: 'spend_guard_unavailable' })
    expect(readAssistantConfig({ ...base, VERCEL_ENV: 'preview', APP_ENV: 'staging', SUPABASE_SERVICE_ROLE_KEY: 's', NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co' })).toMatchObject({ configured: true, spendGuard: true })
    // in the Preview a real provider is only the official API (or a loopback test double)
    expect(readAssistantConfig({ ...base, VERCEL_ENV: 'preview', SUPABASE_SERVICE_ROLE_KEY: 's', NEXT_PUBLIC_SUPABASE_URL: 'https://x.supabase.co', ANTHROPIC_BASE_URL: 'https://proxy.example.com' })).toEqual({ configured: false, reason: 'invalid_base_url' })
    expect(readAssistantConfig({ ...base, VERCEL_ENV: 'production', APP_ENV: 'production' })).toMatchObject({ configured: true, spendGuard: false })
    expect(readAssistantConfig({ ...base, APP_ENV: 'production' })).toMatchObject({ configured: true, spendGuard: false })
  })
})

describe('worst-case reservation', () => {
  it('input × 1.10 + 64 at the highest input rate (cache write, long context) + max_tokens at the highest output rate', () => {
    const opus = findModel(OPUS)!, haiku = findModel(HAIKU)!
    expect(inputBound(1000)).toBe(1164)
    expect(worstCaseNanos(opus, 1000, 8000)).toBe(1164n * 5000n + 8000n * 20000n)
    // Haiku: long-context prices are the highest (cache write 625, output 2500)
    expect(worstCaseNanos(haiku, 1000, 8000)).toBe(1164n * 625n + 8000n * 2500n)
    // never below the real cost of any usage within the bounds
    for (const m of [HAIKU, SONNET, OPUS, FABLE].map((id) => findModel(id)!)) {
      const reserve = worstCaseNanos(m, 50_000, 8000)
      for (const u of [{ input: 55_000, output: 8000, cacheRead: 0, cacheWrite: 0 }, { input: 0, output: 8000, cacheRead: 0, cacheWrite: 55_000 }, { input: 0, output: 8000, cacheRead: 55_000, cacheWrite: 0 }])
        expect(callCostNanos(m, u)!).toBeLessThanOrEqual(reserve)
    }
  })
})

describe('every real call goes through the guard', () => {
  it('a guarded adapter refuses a request without a ticket, and a forged ticket (nothing sent)', async () => {
    await expect(raw().complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    await expect(raw().complete(req(HAIKU), { ...opts(), guardTicket: 'call-1' })).rejects.toMatchObject({ code: 'spend_guard' })
    expect(messageCalls()).toBe(0)
    expect(takeTicket('anything')).toBe(false)
  })

  it('in the Preview environment the adapter is guarded even if the caller says off', async () => {
    const prev = process.env.VERCEL_ENV
    process.env.VERCEL_ENV = 'preview'
    try {
      const p = anthropicProvider({ apiKey: KEY, baseURL: api.url, testDouble: false, spendGuard: 'off' })
      await expect(p.complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
      const td = anthropicProvider({ apiKey: KEY, baseURL: api.url, testDouble: true })
      await expect(td.complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    } finally { if (prev === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = prev }
    expect(messageCalls()).toBe(0)
  })

  it('ok: reserves the worst case first, sends, settles the real cost and logs company/user/turn/model/tokens', async () => {
    const store = memoryStore([HAIKU, SONNET])
    const g = guardedProvider(raw(), store, scope)
    const res = await g.complete(req(SONNET), opts())
    expect(res.model).toBe(SONNET)
    expect(api.seen.map((s) => s.path)).toEqual(['/v1/messages/count_tokens', '/v1/messages'])
    const row = store.rows[0]
    expect(row).toMatchObject({ scope, model: SONNET, served: SONNET, status: 'settled', outcome: 'ok', reserved: worstCaseNanos(findModel(SONNET)!, 1000, 8000) })
    expect(row.cost).toBe(callCostNanos(findModel(SONNET)!, { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }))
    expect(row.usage).toEqual({ input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 })
    expect(row.requestId).toMatch(/^msg_fake_/)
    expect(store.totals().held).toBe(0n)
  })

  it('a model that is not approved (or not registered) is refused before anything is sent', async () => {
    const store = memoryStore([HAIKU])
    await expect(guardedProvider(raw(), store, scope).complete(req(OPUS), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    await expect(guardedProvider(raw(), store, scope).complete(req('claude-imaginary-9'), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    expect(api.seen).toHaveLength(0)   // nothing at all reached the provider: not even count_tokens
    expect(store.rows.map((r) => [r.model, r.status, r.outcome])).toEqual([[OPUS, 'refused', 'model_not_allowed']])
  })

  it('max_tokens above the bound and inputs above the bound are refused (nothing sent)', async () => {
    const store = memoryStore([HAIKU])
    await expect(guardedProvider(raw(), store, scope).complete(req(HAIKU, 20_000), opts())).rejects.toBeInstanceOf(SpendGuardError)
    api.next = { inTokens: GUARD_MAX_INPUT + 1, outTokens: 1 }
    await expect(guardedProvider(raw(), store, scope).complete(req(HAIKU), opts())).rejects.toBeInstanceOf(SpendGuardError)
    expect(messageCalls()).toBe(0)
  })

  it('the budget: a call whose worst case does not fit is refused; spending stops at the cap', async () => {
    const store = memoryStore([OPUS], 400_000_000n)   // US$0.40 left
    const g = guardedProvider(raw(), store, scope)
    api.next = { inTokens: 1000, outTokens: 8000 }
    await g.complete(req(OPUS), opts())                          // reserve 0.1658, real 0.164
    await g.complete(req(OPUS), opts())                          // reserve 0.1658 (0.164 + 0.1658 ≤ 0.40)
    await expect(g.complete(req(OPUS), opts())).rejects.toMatchObject({ code: 'budget_exceeded' })
    expect(messageCalls()).toBe(2)
    expect(store.totals().spent).toBeLessThanOrEqual(400_000_000n)
  })

  it('an error response before the answer started is released; cuts and timeouts are charged in full', async () => {
    const store = memoryStore([HAIKU])
    const g = guardedProvider(raw(), store, scope)
    api.next = { inTokens: 1000, outTokens: 10, status: 400 }
    await expect(g.complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'bad_request' })
    api.next = { inTokens: 1000, outTokens: 10, status: 529 }
    await expect(g.complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'overloaded' })
    api.next = { inTokens: 1000, outTokens: 10, cutAfterStart: true }
    await expect(g.complete(req(HAIKU), opts())).rejects.toBeInstanceOf(ProviderError)
    api.next = { inTokens: 1000, outTokens: 10, delayMs: 3000 }
    const ctl = new AbortController(); setTimeout(() => ctl.abort('cancelled'), 200)
    await expect(g.complete(req(HAIKU), { signal: ctl.signal, timeoutMs: 10000 })).rejects.toMatchObject({ code: 'cancelled' })
    expect(store.rows.map((r) => [r.status, r.outcome, r.cost === r.reserved])).toEqual([
      ['released', 'bad_request', false], ['released', 'overloaded', false], ['settled', 'network', true], ['settled', 'cancelled', true]])
  })

  it('a served model other than the one requested is recorded and charged at its price (unregistered: in full)', async () => {
    const store = memoryStore([HAIKU])
    api.next = { inTokens: 1000, outTokens: 100, served: 'claude-unknown-model' }
    await guardedProvider(raw(), store, scope).complete(req(HAIKU), opts())
    expect(store.rows[0]).toMatchObject({ served: 'claude-unknown-model', outcome: 'model_mismatch', status: 'settled' })
    expect(store.rows[0].cost).toBe(store.rows[0].reserved)
  })

  it('a real cost above the reservation stops the guard: every later call is refused', async () => {
    const store = memoryStore([HAIKU, OPUS])
    api.next = { inTokens: 1000, outTokens: 8000, served: OPUS }   // asked Haiku, billed as Opus: above Haiku's worst case
    await guardedProvider(raw(), store, scope).complete(req(HAIKU), opts())
    expect(store.rows[0].status).toBe('unsafe')
    api.next = { inTokens: 1000, outTokens: 100 }
    await expect(guardedProvider(raw(), store, scope).complete(req(HAIKU), opts())).rejects.toBeInstanceOf(SpendGuardError)
    expect(store.rows[1]).toMatchObject({ status: 'refused', outcome: 'stopped' })
  })

  it('the store unavailable: no call is sent', async () => {
    const broken: SpendStore = { state: async () => { throw new Error('db down') }, reserve: async () => { throw new Error('db down') }, settle: async () => 'settled' }
    await expect(guardedProvider(raw(), broken, scope).complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    expect(api.seen).toHaveLength(0)   // not even the token count
    const half: SpendStore = { state: async () => ({ allowedModels: [HAIKU], stopped: false, remainingNanos: CAP }), reserve: async () => { throw new Error('db down') }, settle: async () => 'settled' }
    await expect(guardedProvider(raw(), half, scope).complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    expect(messageCalls()).toBe(0)
  })

  it('concurrency: 40 simultaneous Opus calls never exceed the cap together', async () => {
    const store = memoryStore([OPUS], 1_000_000_000n)          // US$1.00
    api.next = { inTokens: 1000, outTokens: 8000, delayMs: 50 }
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => guardedProvider(raw(), store, scope).complete(req(OPUS), opts())))
    const ok = results.filter((r) => r.status === 'fulfilled').length
    const per = worstCaseNanos(findModel(OPUS)!, 1000, 8000)
    expect(ok).toBe(Number(1_000_000_000n / per))             // exactly as many as fit (reservations held concurrently)
    expect(results.filter((r) => r.status === 'rejected' && (r.reason as ProviderError).code === 'budget_exceeded').length).toBe(40 - ok)
    expect(messageCalls()).toBe(ok)
    expect(store.totals().spent).toBeLessThanOrEqual(1_000_000_000n)
    expect(store.totals().held).toBe(0n)
  })
})

describe('R4: nothing reaches Anthropic before the database admits the model (not even count_tokens)', () => {
  it('with no model approved (the default) every model is refused locally: zero requests of any kind, refusal logged', async () => {
    const store = memoryStore([])
    for (const m of [HAIKU, SONNET, OPUS, FABLE]) await expect(guardedProvider(raw(), store, scope).complete(req(m), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    expect(api.seen).toEqual([])
    expect(store.rows.map((r) => [r.model, r.status, r.outcome])).toEqual([HAIKU, SONNET, OPUS, FABLE].map((m) => [m, 'refused', 'model_not_allowed']))
    expect(store.totals()).toEqual({ spent: 0n, held: 0n })
  })

  it('the admission is read before anything is sent; the token count comes only after it', async () => {
    const store = memoryStore([SONNET])
    const events: string[] = []
    const spy: SpendStore = {
      state: async () => { events.push(`state (requests so far: ${api.seen.length})`); return store.state() },
      reserve: async (s, m, n) => { events.push(`reserve (requests so far: ${api.seen.length})`); return store.reserve(s, m, n) },
      settle: async (c, s) => { events.push(`settle (requests so far: ${api.seen.length})`); return store.settle(c, s) },
    }
    await guardedProvider(raw(), spy, scope).complete(req(SONNET), opts())
    expect(events).toEqual(['state (requests so far: 0)', 'reserve (requests so far: 1)', 'settle (requests so far: 2)'])
    expect(api.seen.map((s) => s.path)).toEqual(['/v1/messages/count_tokens', '/v1/messages'])
  })

  it('a stopped guard or a budget below the smallest possible call: refused locally, zero requests, refusal logged', async () => {
    const stopped = memoryStore([HAIKU])
    stopped.stops('cost above reservation')
    await expect(guardedProvider(raw(), stopped, scope).complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    expect(stopped.rows.map((r) => r.outcome)).toEqual(['stopped'])
    const poor = memoryStore([OPUS], worstCaseNanos(findModel(OPUS)!, 0, 8000) - 1n)   // not even an empty prompt fits
    await expect(guardedProvider(raw(), poor, scope).complete(req(OPUS), opts())).rejects.toMatchObject({ code: 'budget_exceeded' })
    expect(poor.rows.map((r) => r.outcome)).toEqual(['budget_exceeded'])
    expect(api.seen).toEqual([])
  })

  it('the adapter never counts tokens without a permit of the guard (none, forged, or replayed)', async () => {
    await expect(raw().countInputTokens(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    await expect(raw().countInputTokens(req(HAIKU), { ...opts(), guardPermit: '00000000-0000-4000-8000-000000000000' })).rejects.toMatchObject({ code: 'spend_guard' })
    expect(takePermit('anything')).toBe(false)
    // a permit is consumed by its count and withdrawn after it: after a guarded call none is left to replay
    await guardedProvider(raw(), memoryStore([HAIKU]), scope).complete(req(HAIKU), opts())
    api.seen.length = 0
    await expect(raw().countInputTokens(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    expect(api.seen).toEqual([])
  })

  it('in the Preview environment the adapter refuses to count without a permit even if the caller says off', async () => {
    const prev = process.env.VERCEL_ENV
    process.env.VERCEL_ENV = 'preview'
    try {
      const p = anthropicProvider({ apiKey: KEY, baseURL: api.url, testDouble: false, spendGuard: 'off' })
      await expect(p.countInputTokens(req(HAIKU), opts())).rejects.toMatchObject({ code: 'spend_guard' })
    } finally { if (prev === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = prev }
    expect(api.seen).toEqual([])
  })

  it('races with the owner: approved in between → that reservation is released, this call is still not sent; revoked in between → refused by the reservation', async () => {
    // the admission saw the model unapproved, the database approved it before the refusal was logged
    const late = memoryStore([])
    const lateSpy: SpendStore = { state: () => late.state(), reserve: (s, m, n) => { late.allowed.push(m); return late.reserve(s, m, n) }, settle: (c, s) => late.settle(c, s) }
    await expect(guardedProvider(raw(), lateSpy, scope).complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    expect(late.rows.map((r) => [r.status, r.outcome, r.cost])).toEqual([['released', 'admission_refused', 0n]])
    expect(api.seen).toEqual([])
    // the admission saw it approved (the count may happen), the owner revoked it before the reservation: no message
    const early = memoryStore([HAIKU])
    const earlySpy: SpendStore = { state: async () => { const s = await early.state(); early.allowed.length = 0; return s }, reserve: (s, m, n) => early.reserve(s, m, n), settle: (c, s) => early.settle(c, s) }
    await expect(guardedProvider(raw(), earlySpy, scope).complete(req(HAIKU), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    expect(messageCalls()).toBe(0)
    expect(early.rows.map((r) => r.outcome)).toEqual(['model_not_allowed'])
  })

  it('the cap and the default stay: US$4.50 cap, nothing approved by any code (only the owner, in the database)', () => {
    const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|js|mjs)$/.test(n) ? [p] : [] })
    for (const f of files('src')) expect(readFileSync(f, 'utf8'), f).not.toMatch(/ai_spend_allow_models|allowed_models\s*=|ai_spend_resume/)
    const mig = readFileSync(join('supabase', 'migrations', '0054_ai_spend_guard.sql'), 'utf8')
    expect(mig).toMatch(/cap_nanos bigint not null default 4500000000 check \(cap_nanos > 0 and cap_nanos <= 4500000000\)/)
    expect(mig).toMatch(/allowed_models text\[\] not null default '\{\}'/)
  })
})

describe('no other route to the provider', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx|js|mjs)$/.test(n) ? [p] : [] })
  const src = files('src')
  it('only the adapter imports the SDK or names the API host; the browser never sees the key', () => {
    const sdk = src.filter((f) => /@anthropic-ai\/sdk|new Anthropic\(|fetch\([^)]*anthropic/.test(readFileSync(f, 'utf8')))
    expect(sdk).toEqual([join('src', 'lib', 'intelligence', 'adapters', 'anthropic.ts')])
    // the API host is named only by the adapter's SDK default and the config's Preview check of the base URL
    expect(src.filter((f) => /api\.anthropic\.com/.test(readFileSync(f, 'utf8')))).toEqual([join('src', 'lib', 'assistant', 'config.ts')])
    for (const f of src) {
      const s = readFileSync(f, 'utf8')
      expect(s, f).not.toMatch(/NEXT_PUBLIC_[A-Z_]*ANTHROPIC|NEXT_PUBLIC_[A-Z_]*ASSISTANT_SERVER/)
      if (/^'use client'/.test(s)) expect(s, f).not.toMatch(/intelligence\/adapters|intelligence\/spend-guard|@anthropic-ai/)
    }
  })
  it('only the assistant service builds a provider, and always through providerFor (guarded in the Preview)', () => {
    const users = src.filter((f) => /anthropicProvider\(/.test(readFileSync(f, 'utf8')) && !f.endsWith(join('adapters', 'anthropic.ts')))
    expect(users).toEqual([join('src', 'lib', 'assistant', 'service.ts')])
    const s = readFileSync(join('src', 'lib', 'assistant', 'service.ts'), 'utf8')
    expect(s.match(/anthropicProvider\(/g)).toHaveLength(1)
    expect(s).toMatch(/if \(!cfg\.spendGuard\) return raw\n[^\n]*supabaseSpendStore[^\n]*\n\s*return guardedProvider\(raw, store, scope/)
  })
})
