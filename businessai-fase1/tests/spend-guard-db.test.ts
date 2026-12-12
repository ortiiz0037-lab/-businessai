/**
 * The Preview spend guard END TO END against a LOCAL database (migration 0054) through PostgREST and the real
 * service-role client (the exact production code path of supabaseSpendStore), with a local fake of the Anthropic
 * API (no network, no key, no cost). Opt-in: runs only when SPEND_GUARD_DB is set:
 *
 *   SPEND_GUARD_DB=<db with 0001–0045 + the staging marker + 0054, allowed models: Opus and Haiku, nothing spent>
 *   PG_SOCKET=<unix socket dir> PG_PORT=5432 PGRST_BIN=<postgrest binary>  npx vitest run tests/spend-guard-db.test.ts
 *
 * What it shows: several server instances (separate clients and providers) calling at the same time can never
 * exceed US$4.50 together; spending and reservations survive a restart of the API layer; nothing but the service
 * role may use the guard; every call is logged with company, user, turn, model, cost, tokens and result.
 */
import http from 'node:http'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { anthropicProvider } from '@/lib/intelligence/adapters/anthropic'
import { guardedProvider, supabaseSpendStore, worstCaseNanos } from '@/lib/intelligence/spend-guard'
import { findModel } from '@/lib/intelligence/registry'
import { callCostNanos } from '@/lib/intelligence/cost'
import type { ProviderError } from '@/lib/intelligence/types'

const DB = process.env.SPEND_GUARD_DB
const KEY = 'fake-local-key'
const OPUS = 'claude-opus-5-5', HAIKU = 'claude-haiku-5-5', SONNET = 'claude-sonnet-5-5'

describe.skipIf(!DB)('spend guard against the database (0054), several instances at once', () => {
  const SECRET = randomBytes(36).toString('base64url')
  const b64 = (s: string) => Buffer.from(s).toString('base64url')
  const jwt = (p: object) => { const h = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' })), b = b64(JSON.stringify(p)); return `${h}.${b}.${createHmac('sha256', SECRET).update(`${h}.${b}`).digest('base64url')}` }
  const now = Math.floor(Date.now() / 1000)
  const SERVICE = jwt({ role: 'service_role', iat: now, exp: now + 3600 })
  const USER = jwt({ role: 'authenticated', sub: randomUUID(), iat: now, exp: now + 3600 })
  const ANON = jwt({ role: 'anon', iat: now, exp: now + 3600 })
  const PORT = 45000 + Math.floor(Math.random() * 1000)
  const URL_ = `http://127.0.0.1:${PORT}`
  const work = mkdtempSync(join(tmpdir(), 'ba-sg-'))
  let pgrst: ChildProcess | null = null
  let api: http.Server, apiUrl = ''
  let messages = 0
  let counts = 0   // count_tokens requests (the free endpoint): must stay 0 for a model that is not approved

  const startPgrst = async () => {
    writeFileSync(join(work, 'p.conf'), [`db-uri = "postgres://authenticator@/${DB}?host=${process.env.PG_SOCKET}&port=${process.env.PG_PORT ?? 5432}"`, 'db-schemas = "public"', 'db-anon-role = "anon"',
      'db-pool = 20', `jwt-secret = "${SECRET}"`, 'server-host = "127.0.0.1"', `server-port = ${PORT}`, 'log-level = "warn"'].join('\n'))
    pgrst = spawn(process.env.PGRST_BIN!, [join(work, 'p.conf')], { stdio: 'ignore' })
    for (let i = 0; i < 100; i++) { try { if ((await fetch(URL_)).status < 500) return } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 100)) }
    throw new Error('postgrest not ready')
  }
  const stopPgrst = async () => { if (!pgrst) return; const p = pgrst; pgrst = null; p.kill('SIGTERM'); await new Promise((r) => p.once('exit', r)) }
  // PostgREST serves /rpc/… directly; the client speaks to the Supabase gateway path /rest/v1/rpc/…
  const direct: typeof fetch = (u, i) => fetch(String(u).replace('/rest/v1/', '/'), i)
  const instance = () => {
    const sb = createClient(URL_, SERVICE, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: direct } })
    return { sb, store: supabaseSpendStore((fn, args) => sb.rpc(fn, args)) }
  }
  const status = async () => {
    const { data, error } = await instance().sb.rpc('ai_spend_status')
    if (error) throw new Error(error.message)
    const r = (data as Record<string, unknown>[])[0]
    return { cap: BigInt(r.cap_nanos as number), spent: BigInt(r.spent_nanos as number), reserved: BigInt(r.reserved_nanos as number), remaining: BigInt(r.remaining_nanos as number), stopped: r.stopped as boolean, calls: Number(r.calls) }
  }
  const req = (model: string) => ({ model, system: 'Eres BusinessAI.', messages: [{ role: 'user' as const, parts: [{ type: 'text' as const, text: 'Resumen de ventas' }] }], tools: [], maxOutputTokens: 8000 })
  const opts = () => ({ signal: new AbortController().signal, timeoutMs: 20000 })

  beforeAll(async () => {
    api = http.createServer((rq, rs) => {
      let raw = ''
      rq.on('data', (d) => { raw += d })
      rq.on('end', () => {
        const body = JSON.parse(raw)
        if (rq.url === '/v1/messages/count_tokens') { counts++; rs.writeHead(200, { 'content-type': 'application/json' }); return rs.end('{"input_tokens":1000}') }
        messages++
        rs.writeHead(200, { 'content-type': 'text/event-stream' })
        const ev = (n: string, d: unknown) => rs.write(`event: ${n}\ndata: ${JSON.stringify(d)}\n\n`)
        ev('message_start', { type: 'message_start', message: { id: `msg_db_${messages}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1000, output_tokens: 1 } } })
        ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
        setTimeout(() => {   // the calls overlap: every reservation is held while the others are being decided
          ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })
          ev('content_block_stop', { type: 'content_block_stop', index: 0 })
          ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8000 } })
          ev('message_stop', { type: 'message_stop' })
          rs.end()
        }, 300)
      })
    })
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()))
    apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`
    await startPgrst()
  }, 30000)
  afterAll(async () => {
    await stopPgrst()
    await new Promise((r) => { api?.closeAllConnections(); api?.close(r) })
    rmSync(work, { recursive: true, force: true })
  })

  it('starts empty with the US$4.50 cap', async () => {
    expect(await status()).toMatchObject({ cap: 4_500_000_000n, spent: 0n, reserved: 0n, stopped: false, calls: 0 })
  })

  it('nobody but the service role may reserve, settle or read the guard', async () => {
    for (const token of [USER, ANON]) {
      const sb = createClient(URL_, token, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: direct } })
      const r1 = await sb.rpc('ai_spend_reserve', { p_company: randomUUID(), p_user: randomUUID(), p_turn: randomUUID(), p_model: HAIKU, p_reserve_nanos: 1 })
      const r2 = await sb.rpc('ai_spend_status')
      expect(r1.error).not.toBeNull(); expect(r2.error).not.toBeNull()
    }
    expect((await status()).calls).toBe(0)
  })

  it('60 simultaneous Opus calls from 4 server instances: exactly as many as fit in US$4.50, never more', async () => {
    const instances = Array.from({ length: 4 }, instance)
    const companies = Array.from({ length: 3 }, () => randomUUID())
    const results = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => {
      const { store } = instances[i % 4]
      const raw = anthropicProvider({ apiKey: KEY, baseURL: apiUrl, testDouble: false, spendGuard: 'required' })
      return guardedProvider(raw, store, { companyId: companies[i % 3], userId: randomUUID(), turnId: randomUUID() }).complete(req(OPUS), opts())
    }))
    const per = worstCaseNanos(findModel(OPUS)!, 1000, 8000)
    const fit = Number(4_500_000_000n / per)
    const ok = results.filter((r) => r.status === 'fulfilled').length
    expect(ok).toBe(fit)
    expect(messages).toBe(fit)
    expect(results.filter((r) => r.status === 'rejected').map((r) => ((r as PromiseRejectedResult).reason as ProviderError).code)).toEqual(Array(60 - fit).fill('budget_exceeded'))
    const real = callCostNanos(findModel(OPUS)!, { input: 1000, output: 8000, cacheRead: 0, cacheWrite: 0 })!
    expect(await status()).toMatchObject({ spent: real * BigInt(fit), reserved: 0n, calls: 60 })
  }, 60000)

  it('a model that is not approved is refused and logged; the remaining budget is still usable by an approved one', async () => {
    const { store } = instance()
    const raw = () => anthropicProvider({ apiKey: KEY, baseURL: apiUrl, testDouble: false, spendGuard: 'required' })
    const before = messages, countsBefore = counts, callsBefore = (await status()).calls
    await expect(guardedProvider(raw(), store, { companyId: randomUUID(), userId: randomUUID(), turnId: randomUUID() }).complete(req(SONNET), opts())).rejects.toMatchObject({ code: 'model_not_allowed' })
    // decided by the database before any contact with the provider: not even the free token count was requested
    expect([messages, counts]).toEqual([before, countsBefore])
    expect((await status()).calls).toBe(callsBefore + 1)   // the refusal is logged
    await guardedProvider(raw(), store, { companyId: randomUUID(), userId: randomUUID(), turnId: randomUUID() }).complete(req(HAIKU), opts())
    expect([messages, counts]).toEqual([before + 1, countsBefore + 1])
  }, 30000)

  it('spending and the log survive a restart of the API layer (state lives in the database)', async () => {
    const before = await status()
    await stopPgrst()
    await startPgrst()
    const after = await status()
    expect(after).toEqual(before)
    expect(after.spent + after.reserved).toBeLessThanOrEqual(4_500_000_000n)
  }, 30000)
})
