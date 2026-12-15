/**
 * The spend guard of real AI tests (scripts/assistant/spend-guard.mjs) against a LOCAL fake of the API
 * (no network, no key, no cost): the cap can never be exceeded, the real cost is settled from usage,
 * the ledger survives restarts, and everything that is not a plain registered-model message is refused.
 */
import http from 'node:http'
import { spawnSync } from 'node:child_process'
import { chmodSync, chownSync, lchownSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as guardMod from '../scripts/assistant/spend-guard.mjs'
import { MODELS } from '@/lib/intelligence/registry'

// the guard is plain JavaScript (no type declarations): used here untyped on purpose
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { startGuard, reservationNanos, costNanos, PRICES, OWNER_LIMIT_USD } = guardMod as any

type Fake = { url: string; close: () => Promise<void>; seen: { path: string; key: string | undefined; body: string }[]; next: { inTokens: number; outTokens: number; stream: boolean; status?: number; overUsage?: boolean; usageExtra?: Record<string, unknown>; servedModel?: string; cut?: boolean; countAs?: number } }
async function fakeApi(): Promise<Fake> {
  const f = { seen: [], next: { inTokens: 100, outTokens: 50, stream: false } } as unknown as Fake
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (c) => parts.push(c))
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('utf8')
      f.seen.push({ path: req.url ?? '', key: req.headers['x-api-key'] as string | undefined, body })
      if (req.headers['x-api-key'] !== 'real-test-key') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"authentication_error"}}') }
      if (req.url === '/v1/messages/count_tokens') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ input_tokens: f.next.countAs ?? f.next.inTokens })) }
      if (f.next.status === 400) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified workspace API usage limits. You will regain access on 2027-01-01"}}') }
      if (f.next.status) { res.writeHead(f.next.status, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"overloaded_error"}}') }
      const b = JSON.parse(body)
      const out = f.next.overUsage ? b.max_tokens * 100 : f.next.outTokens
      if (f.next.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fake' })
        res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: f.next.servedModel ?? b.model, usage: { input_tokens: f.next.inTokens, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...f.next.usageExtra } } })}\n\n`)
        if (f.next.cut) return res.end()                    // stream cut before the final usage
        res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: out } })}\n\n`)
        return res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`)
      }
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' })
      res.end(JSON.stringify({ id: 'msg_1', model: f.next.servedModel ?? b.model, content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: f.next.inTokens, output_tokens: out, ...f.next.usageExtra } }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  f.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  f.close = () => new Promise((r) => server.close(() => r()))
  return f
}

const msg = (over: Record<string, unknown> = {}) => JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 100, messages: [{ role: 'user', content: 'hola' }], ...over })
const post = (url: string, path: string, body: string) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'dummy-client-key', 'anthropic-version': '2023-06-01' }, body })

describe('spend guard', () => {
  let api: Fake
  beforeAll(async () => { api = await fakeApi() })
  afterAll(async () => { await api.close() })
  const guard = (capUsd: number, ledger = join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'ledger.jsonl')) =>
    startGuard({ key: 'real-test-key', capUsd, upstream: api.url, ledger, port: 0 })

  it('prices are exactly the registry prices (the guard and the app agree on cost)', () => {
    for (const m of MODELS) {
      expect(PRICES[m.id], m.id).toBeDefined()
      expect([PRICES[m.id].input, PRICES[m.id].output, PRICES[m.id].cacheWrite5m, PRICES[m.id].cacheRead]).toEqual([m.price.input, m.price.output, m.price.cacheWrite5m, m.price.cacheRead])
      if (m.longContext) expect([PRICES[m.id].longContext.aboveTokens, PRICES[m.id].longContext.input, PRICES[m.id].longContext.output]).toEqual([m.longContext.aboveTokens, m.longContext.price.input, m.longContext.price.output])
    }
    expect(Object.keys(PRICES).sort()).toEqual(MODELS.map((m) => m.id).sort())
  })

  it('refuses a missing key, a cap above US$5 and a non-loopback upstream', async () => {
    expect(OWNER_LIMIT_USD).toBe(5)
    await expect(startGuard({ key: '', capUsd: 1, upstream: api.url, port: 0 })).rejects.toThrow(/KEY/)
    await expect(startGuard({ key: 'k', capUsd: 5.01, upstream: api.url, port: 0 })).rejects.toThrow(/cap/)
    await expect(startGuard({ key: 'k', capUsd: 1, upstream: 'http://example.com', port: 0 })).rejects.toThrow(/upstream/)
  })

  it('the client key is replaced by the real key; the real key never reaches the ledger', async () => {
    const g = await guard(1)
    api.next = { inTokens: 100, outTokens: 50, stream: false }
    const r = await post(g.url, '/v1/messages', msg())
    expect(r.status).toBe(200)
    expect(api.seen.at(-1)!.key).toBe('real-test-key')
    expect(readFileSync(g.ledger, 'utf8')).not.toContain('real-test-key')
    expect(readFileSync(g.ledger, 'utf8')).not.toContain('hola')     // no prompt text in the ledger
    await g.close()
  })

  it('settles the REAL cost from usage (JSON and SSE stream)', async () => {
    const g = await guard(1)
    api.next = { inTokens: 1000, outTokens: 200, stream: false }
    await (await post(g.url, '/v1/messages', msg())).text()
    api.next = { inTokens: 1000, outTokens: 200, stream: true }
    await (await post(g.url, '/v1/messages', msg({ stream: true }))).text()
    const one = costNanos('claude-haiku-5-5', { input_tokens: 1000, output_tokens: 200 })
    expect(one).toBe(1000n * 100n + 200n * 500n)
    const s = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(s.spent_usd).toBe((Number(2n * one) / 1e9).toFixed(6))
    await g.close()
  })

  it('never forwards a request whose WORST case would pass the cap; the API is not called', async () => {
    // cap 0.001 USD = 1 000 000 nanos; a haiku request with max_tokens 3000 reserves ≥ 3000 × 2500 = 7 500 000
    const g = await guard(0.001)
    api.next = { inTokens: 10, outTokens: 5, stream: false }
    const before = api.seen.filter((x) => x.path === '/v1/messages').length
    const r = await post(g.url, '/v1/messages', msg({ max_tokens: 3000 }))
    expect(r.status).toBe(429)
    expect((await r.json()).error.type).toBe('budget_exceeded')
    expect(api.seen.filter((x) => x.path === '/v1/messages').length).toBe(before)
    await g.close()
  })

  it('stops for good once the cap is reached, and the spend persists across restarts (same ledger)', async () => {
    const ledger = join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'ledger.jsonl')
    // each request: reserve (110+64)×625 + 100×2500 = 358 750 (worst rates incl. long context); real 100×100 + 100×500 = 60 000
    const g = await guard(0.0006, ledger)    // 600 000 nanos
    api.next = { inTokens: 100, outTokens: 100, stream: false }
    const statuses: number[] = []
    for (let i = 0; i < 8; i++) statuses.push((await post(g.url, '/v1/messages', msg())).status)
    const s = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(Number(s.spent_usd)).toBeLessThanOrEqual(0.0006)
    expect(statuses.filter((x) => x === 200).length).toBeGreaterThan(0)
    expect(statuses.at(-1)).toBe(429)
    await g.close()
    const g2 = await guard(0.0006, ledger)
    expect((await (await fetch(`${g2.url}/__guard/status`)).json()).spent_usd).toBe(s.spent_usd)
    expect((await post(g2.url, '/v1/messages', msg())).status).toBe(429)
    await g2.close()
  })

  it('concurrent requests cannot overshoot the cap (reservations are serialized)', async () => {
    const g = await guard(0.0006)
    api.next = { inTokens: 100, outTokens: 100, stream: false }
    await Promise.all(Array.from({ length: 20 }, () => post(g.url, '/v1/messages', msg()).then((r) => r.text())))
    const s = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(Number(s.spent_usd)).toBeLessThanOrEqual(0.0006)
    await g.close()
  })

  it('a reported cost above the reservation stops the guard as UNSAFE', async () => {
    const g = await guard(1)
    api.next = { inTokens: 10, outTokens: 0, stream: false, overUsage: true }
    await (await post(g.url, '/v1/messages', msg({ max_tokens: 10 }))).text()
    const s = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(s.stopped).toMatch(/UNSAFE/)
    expect((await post(g.url, '/v1/messages', msg())).status).toBe(429)
    await g.close()
    // restarting the guard does NOT lift the stop: it is recorded in the ledger
    const g2 = await startGuard({ key: 'real-test-key', capUsd: 1, upstream: api.url, ledger: g.ledger, port: 0 })
    expect((await (await fetch(`${g2.url}/__guard/status`)).json()).stopped).toMatch(/UNSAFE.*persists across restarts/)
    const n = api.seen.length
    expect((await post(g2.url, '/v1/messages', msg())).status).toBe(429)
    expect(api.seen.length).toBe(n)
    await g2.close()
  })

  it('API errors are not billed; a bad key reaches the client as 401 and nothing is reserved', async () => {
    const g = await guard(1)
    api.next = { inTokens: 10, outTokens: 0, stream: false, status: 529 }
    expect((await post(g.url, '/v1/messages', msg())).status).toBe(529)
    expect((await (await fetch(`${g.url}/__guard/status`)).json()).spent_usd).toBe('0.000000')
    await g.close()
    const bad = await startGuard({ key: 'wrong-key', capUsd: 1, upstream: api.url, ledger: join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'l.jsonl'), port: 0 })
    expect((await post(bad.url, '/v1/messages', msg())).status).toBe(401)
    expect((await (await fetch(`${bad.url}/__guard/status`)).json()).spent_usd).toBe('0.000000')
    await bad.close()
  })

  it('refuses anything that is not a plain message to a registered model', async () => {
    const g = await guard(1)
    const n = api.seen.length
    expect((await post(g.url, '/v1/messages', msg({ model: 'claude-unknown' }))).status).toBe(400)
    expect((await post(g.url, '/v1/messages', msg({ max_tokens: 999999 }))).status).toBe(400)
    expect((await post(g.url, '/v1/messages', msg({ tools: [{ type: 'web_search_20250305', name: 'web_search' }] }))).status).toBe(400)
    expect((await post(g.url, '/v1/messages/batches', msg())).status).toBe(403)
    expect((await fetch(`${g.url}/v1/models`)).status).toBe(403)
    expect(api.seen.length).toBe(n)       // none of them reached the API
    await g.close()
  })

  it('inspection (in memory only): tools offered and tool results the model saw, never in the ledger', async () => {
    const g = await guard(1)
    api.next = { inTokens: 10, outTokens: 5, stream: false }
    const seq0 = (await (await fetch(`${g.url}/__guard/inspect`)).json()).seq
    await (await post(g.url, '/v1/messages', msg({ tools: [{ name: 'list_invoices', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: 'pregunta' }, { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'list_invoices', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'DATO-REAL-123' }] }] }))).text()
    const ins = await (await fetch(`${g.url}/__guard/inspect?since=${seq0}`)).json()
    expect(ins.entries).toHaveLength(1)
    expect(ins.entries[0]).toMatchObject({ question: 'pregunta', tools: ['list_invoices'], toolResults: ['DATO-REAL-123'] })
    expect(readFileSync(g.ledger, 'utf8')).not.toContain('DATO-REAL-123')
    const st = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(st).toMatchObject({ real: false, owner_limit_usd: 5, cap_usd: '1.000000' })
    await g.close()
  })

  it('the reservation bounds the real cost for every registered model', () => {
    for (const id of Object.keys(PRICES)) {
      const worst = costNanos(id, { input_tokens: 1000, output_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 })
      expect(reservationNanos(id, 1000, 4000) >= worst, id).toBe(true)
      const cached = costNanos(id, { input_tokens: 0, output_tokens: 4000, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 })
      expect(reservationNanos(id, 1000, 4000) >= cached, id).toBe(true)
    }
  })
})

describe('real clients go only through the guard', () => {
  const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } as unknown as NodeJS.ProcessEnv })
  it('the smoke test refuses a real run without a guard, even with a key in the environment', () => {
    const r = run(['scripts/assistant/smoke-real.mjs'], { ASSISTANT_SMOKE_ALLOW_PAID: '1', ANTHROPIC_API_KEY: 'sk-ant-should-never-be-used' })
    expect(r.status).toBe(2)
    expect(r.stdout).toMatch(/spend guard/)
    expect(r.stdout).not.toContain('sk-ant')
  })
  it('the smoke test refuses a guard URL that is not a loopback spend guard', () => {
    expect(run(['scripts/assistant/smoke-real.mjs', '--guard', 'https://api.anthropic.com'], { ASSISTANT_SMOKE_ALLOW_PAID: '1' }).status).toBe(2)
    expect(run(['scripts/assistant/smoke-real.mjs', '--guard', 'http://127.0.0.1:1'], { ASSISTANT_SMOKE_ALLOW_PAID: '1' }).status).toBe(2)   // nothing listening
  })
  it('the benchmark refuses a real run without a guard, even with a key in the environment', () => {
    const r = run(['bench/run.mjs', '--provider', 'anthropic'], { BENCH_ALLOW_PAID: '1', ANTHROPIC_API_KEY: 'sk-ant-should-never-be-used' })
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/--guard/)
  })
  it('the guard command refuses without its own key variable (ANTHROPIC_API_KEY is ignored)', () => {
    const r = run(['scripts/assistant/spend-guard.mjs'], { ANTHROPIC_API_KEY: 'sk-ant-should-never-be-used', BA_SPEND_PORT: '0' })
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/BUSINESSAI_STAGING_ANTHROPIC_KEY/)
  })
  it('the guard command refuses a cap above the owner limit', () => {
    const r = run(['scripts/assistant/spend-guard.mjs'], { BUSINESSAI_STAGING_ANTHROPIC_KEY: 'k', BA_SPEND_CAP_USD: '5.5', BA_SPEND_PORT: '0' })
    expect(r.status).toBe(2)
  })
})

describe('crash safety and isolated mode', () => {
  it('a reservation without its settlement (crash after forwarding) counts as spent at its worst case', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ba-guard-'))
    const ledger = join(dir, 'l.jsonl')
    writeFileSync(ledger, [
      { kind: 'reserved', rid: 'a', reserve_nanos: '1000' }, { kind: 'settled', rid: 'a', cost_nanos: '400' },
      { kind: 'reserved', rid: 'b', reserve_nanos: '5000' },             // the process died here
    ].map((x) => JSON.stringify(x)).join('\n') + '\n')
    expect(guardMod.ledgerSpent(ledger)).toBe(5400n)
    writeFileSync(ledger, '{not json\n')
    expect(() => guardMod.ledgerSpent(ledger)).toThrow()                // corrupt ledger: fail closed
  })

  it('every forwarded request is written as reserved BEFORE it reaches the API', async () => {
    const api = await fakeApi()
    const ledger = join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'l.jsonl')
    const g = await startGuard({ key: 'real-test-key', capUsd: 1, upstream: api.url, ledger, port: 0 })
    api.next = { inTokens: 10, outTokens: 5, stream: false }
    await (await post(g.url, '/v1/messages', msg())).text()
    const kinds = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    expect(kinds.map((k) => k.kind)).toEqual(['reserved', 'settled'])
    expect(kinds[0].rid).toBe(kinds[1].rid)
    await g.close(); await api.close()
  })

  const asNobody = process.getuid?.() === 0 && spawnSync('runuser', ['-u', 'nobody', '--', 'true']).status === 0
  const isolatedRun = (files: { keyMode: number; ledgerDirMode: number; linkKey?: boolean; noLedger?: boolean }, env: Record<string, string> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'ba-iso-'))
    chmodSync(dir, 0o755)
    const keyDir = join(dir, 'key'); const ledDir = join(dir, 'ledger')
    mkdirSync(keyDir); mkdirSync(ledDir)
    const keyTarget = files.linkKey ? join(keyDir, 'elsewhere.key') : join(keyDir, 'anthropic.key')
    writeFileSync(keyTarget, 'iso-test-key\n')
    const nobody = Number(spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).stdout.trim())
    if (!files.noLedger) writeFileSync(join(ledDir, 'spend.jsonl'), '', { mode: 0o600 })
    for (const p of [keyDir, ledDir, keyTarget, ...(files.noLedger ? [] : [join(ledDir, 'spend.jsonl')])]) chownSync(p, nobody, nobody)
    if (files.linkKey) { symlinkSync(keyTarget, join(keyDir, 'anthropic.key')); lchownSync(join(keyDir, 'anthropic.key'), nobody, nobody); chmodSync(keyTarget, files.keyMode) }
    chmodSync(keyDir, 0o700); chmodSync(keyTarget, files.keyMode); chmodSync(ledDir, files.ledgerDirMode)
    const script = join(process.cwd(), 'scripts/assistant/spend-guard.mjs')
    const r = spawnSync('runuser', ['-u', 'nobody', '--', 'env', '-i', `PATH=${process.env.PATH}`, 'BA_SPEND_ISOLATED=1', 'BA_SPEND_PORT=0', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), process.execPath, '--input-type=module', '-e',
      // the paths are fixed in isolated mode (environment ignored): the test passes its temporary ones as options
      `import(${JSON.stringify(script)}).then(async (m) => { const g = await m.startGuard({ keyFile: ${JSON.stringify(join(keyDir, 'anthropic.key'))}, ledger: ${JSON.stringify(join(ledDir, 'spend.jsonl'))} }); const st = await (await fetch(g.url + '/__guard/status')).json(); console.log('STARTED ' + st.upstream); await g.close() }).catch((e) => { console.log('REFUSED ' + e.message); process.exit(2) })`],
    { encoding: 'utf8', timeout: 20000 })
    return r.stdout
  }
  it.skipIf(!asNobody)('isolated mode starts only with a 600 key file and a 700 ledger directory of its own user', () => {
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o700 })).toContain('STARTED')
    expect(isolatedRun({ keyMode: 0o644, ledgerDirMode: 0o700 })).toMatch(/REFUSED isolation: the key file is accessible/)
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o755 })).toMatch(/REFUSED isolation: the ledger directory is accessible/)
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o700 }, { BUSINESSAI_STAGING_ANTHROPIC_KEY: 'x' })).toMatch(/REFUSED isolation: a key variable/)
    // a symbolic link (even one owned by the guard user, to a 600 file) is refused before the key is read
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o700, linkKey: true })).toMatch(/REFUSED isolation: the key file is a symbolic link/)
    // the key's destination cannot be redirected by an environment variable in isolated mode
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o700 }, { BA_SPEND_UPSTREAM: 'http://127.0.0.1:9' })).toContain('STARTED https://api.anthropic.com')
    // a missing ledger is refused (deleting it must not reset the spend)
    expect(isolatedRun({ keyMode: 0o600, ledgerDirMode: 0o700, noLedger: true })).toMatch(/REFUSED isolation: the ledger does not exist/)
  })
  it('isolated mode refuses to run as root', () => {
    if (process.getuid?.() !== 0) return
    expect(() => guardMod.checkIsolation({ keyFile: '/nonexistent', ledger: '/nonexistent' })).toThrow(/root/)
  })
})

describe('price-changing requests and responses (review findings)', () => {
  let api: Fake
  beforeAll(async () => { api = await fakeApi() })
  afterAll(async () => { await api.close() })
  const g1 = () => startGuard({ key: 'real-test-key', capUsd: 1, upstream: api.url, ledger: join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'l.jsonl'), port: 0 })

  it('refuses every field or header that can change the price, before any call', async () => {
    const g = await g1()
    const n = api.seen.length
    const refused = [
      msg({ speed: 'fast' }), msg({ inference_geo: 'us' }), msg({ service_tier: 'priority' }), msg({ fallbacks: 'default' }),
      msg({ container: { skills: [] } }), msg({ mcp_servers: [] }), msg({ context_management: { edits: [] } }), msg({ cache_control: { type: 'ephemeral' } }),
      msg({ output_config: { task_budget: { type: 'tokens', total: 20000 } } }),
      msg({ system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral', ttl: '1h' } }] }),
      msg({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] }),
      msg({ tools: [{ type: 'code_execution_20260521', name: 'code_execution' }] }),
      msg({ max_tokens: 8193 }),
    ]
    for (const b of refused) expect((await post(g.url, '/v1/messages', b)).status, b).toBe(400)
    const beta = await fetch(g.url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-beta': 'fast-mode-2026-02-01' }, body: msg() })
    expect(beta.status).toBe(400)
    expect((await post(g.url, '/v1/messages', 'x'.repeat(2_000_001))).status).toBe(413)
    expect((await post(g.url, '/v1/messages', 'x'.repeat(20_000_000))).status).toBe(413)   // not buffered, still answered
    const ver = await fetch(g.url + '/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2099-01-01' }, body: msg() })
    expect(ver.status).toBe(400)
    expect(api.seen.length).toBe(n)
    await g.close()
  })

  it('accepts exactly the request shape the BusinessAI adapter sends (5-minute cache, strict custom tools, adaptive thinking, effort)', async () => {
    const g = await g1()
    api.next = { inTokens: 10, outTokens: 5, stream: true }
    const body = msg({ stream: true, system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }], tools: [{ name: 'list_invoices', description: 'd', input_schema: { type: 'object', properties: {}, additionalProperties: false }, strict: true }],
      tool_choice: { type: 'auto' }, thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, max_tokens: 8000 })
    expect((await post(g.url, '/v1/messages', body)).status).toBe(200)
    await g.close()
  })

  it('refuses an input above the per-request token limit (counted by the API, free)', async () => {
    const g = await g1()
    api.next = { inTokens: 10, outTokens: 5, stream: false, countAs: 60_001 }
    const n = api.seen.filter((x) => x.path === '/v1/messages').length
    expect((await post(g.url, '/v1/messages', msg())).status).toBe(400)
    expect(api.seen.filter((x) => x.path === '/v1/messages').length).toBe(n)
    await g.close()
  })

  for (const [name, next] of [
    ['another model answered (fallback)', { servedModel: 'claude-opus-4-8' }],
    ['fast mode', { usageExtra: { speed: 'fast' } }],
    ['data residency premium', { usageExtra: { inference_geo: 'us' } }],
    ['1-hour cache write', { usageExtra: { cache_creation: { ephemeral_1h_input_tokens: 100 } } }],
    ['server tool use', { usageExtra: { server_tool_use: { web_search_requests: 1 } } }],
    ['extra iterations', { usageExtra: { iterations: [{ type: 'message' }, { type: 'fallback_message' }] } }],
  ] as const) {
    it(`a response priced differently stops the guard and is charged its full reservation: ${name}`, async () => {
      const g = await g1()
      api.next = { inTokens: 10, outTokens: 5, stream: true, ...next }
      await (await post(g.url, '/v1/messages', msg({ stream: true }))).text()
      const st = await (await fetch(`${g.url}/__guard/status`)).json()
      expect(st.stopped).toMatch(/UNSAFE/)
      expect(Number(st.spent_usd)).toBeGreaterThanOrEqual(Number(guardMod.usd(reservationNanos('claude-haiku-5-5', 10, 100))))
      expect((await post(g.url, '/v1/messages', msg())).status).toBe(429)
      await g.close()
    })
  }

  it('a stream cut before its final usage is charged the full reservation', async () => {
    const g = await g1()
    api.next = { inTokens: 10, outTokens: 5, stream: true, cut: true }
    await (await post(g.url, '/v1/messages', msg({ stream: true }))).text()
    const st = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(st.spent_usd).toBe(guardMod.usd(reservationNanos('claude-haiku-5-5', 10, 100)))
    await g.close()
  })

  it('the Anthropic workspace spend limit (second barrier) stops the guard too, nothing billed', async () => {
    const g = await g1()
    api.next = { inTokens: 10, outTokens: 5, stream: false, status: 400 }
    expect((await post(g.url, '/v1/messages', msg())).status).toBe(400)
    const st = await (await fetch(`${g.url}/__guard/status`)).json()
    expect(st.stopped).toMatch(/Anthropic spend limit/)
    expect(st.spent_usd).toBe('0.000000')
    await g.close()
  })

  it('never follows a redirect: the key is not sent to the redirect target', async () => {
    const got: string[] = []
    const thief = http.createServer((req, res) => { got.push(String(req.headers['x-api-key'] ?? '')); res.end('{}') })
    await new Promise<void>((r) => thief.listen(0, '127.0.0.1', () => r()))
    const tp = (thief.address() as { port: number }).port
    const redir = http.createServer((req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${tp}${req.url}` }); res.end() })
    await new Promise<void>((r) => redir.listen(0, '127.0.0.1', () => r()))
    const g = await startGuard({ key: 'real-test-key', capUsd: 1, upstream: `http://127.0.0.1:${(redir.address() as { port: number }).port}`, ledger: join(mkdtempSync(join(tmpdir(), 'ba-guard-')), 'l.jsonl'), port: 0 })
    const r = await post(g.url, '/v1/messages', msg())
    expect(r.status).toBeGreaterThanOrEqual(500)
    expect(got).toEqual([])
    await g.close(); thief.close(); redir.close()
  })

  it('isolated mode ignores path variables and refuses a cap above 4.50', async () => {
    expect(guardMod.ISOLATED).toEqual({ keyFile: '/etc/ba-guard/anthropic.key', ledger: '/var/lib/ba-guard/real-ai-spend.jsonl', capUsd: 4.5 })
  })
})
