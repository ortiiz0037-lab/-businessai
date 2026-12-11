#!/usr/bin/env node
/**
 * SPEND GUARD for REAL AI tests: a local metering proxy that is the ONLY process allowed to talk to the
 * Anthropic API during BusinessAI's real-provider tests. It guarantees that the total spend of a test
 * phase never exceeds a hard cap (owner decision: US$5 for the whole phase).
 *
 * How the cap is guaranteed
 *   - The real key is read ONLY here, from BUSINESSAI_STAGING_ANTHROPIC_KEY (a dedicated name: never
 *     ANTHROPIC_API_KEY, which other programs — the development client itself — would also read).
 *     Clients (smoke script, benchmark, app) get a DUMMY key and this proxy's loopback URL.
 *   - Before forwarding a request it RESERVES its worst case:
 *       input  = exact token count from /v1/messages/count_tokens (free) × 1.10 + 64, priced at the most
 *                expensive input rate of the model (cache write / long context included);
 *       output = the request's max_tokens (thinking included: it is billed as output and bounded by
 *                max_tokens) at the most expensive output rate.
 *     It forwards only if  spent + open reservations + this reservation ≤ cap.
 *   - After the response it settles the REAL cost from the usage the API reports. A response whose usage
 *     cannot be read (stream cut, error mid-way) is charged its full reservation. A real cost ABOVE its
 *     reservation is treated as unsafe: the guard charges it, stops accepting requests and says so.
 *   - The ledger (cumulative spend, one line per request: time, model, usage, cost, request id — never
 *     prompts, answers or the key) is a file OUTSIDE the repository, so the cap holds across runs.
 *   - Only POST /v1/messages and POST /v1/messages/count_tokens pass, only for REGISTERED models (prices of
 *     src/lib/intelligence/registry.ts), only custom tools (no server tools such as web search, which are
 *     billed separately), max_tokens ≤ BA_SPEND_MAX_OUTPUT. Everything else is refused.
 *   - Requests are processed ONE AT A TIME (a queue), so a reservation is never raced.
 *
 *   - A crash cannot hide spend: a 'reserved' line is written (and fsync'ed) BEFORE a request is forwarded;
 *     a reservation without its 'settled' line counts as spent at its full worst case on the next start.
 *
 * ISOLATED MODE (owner requirement: the key readable ONLY by this process) — BA_SPEND_ISOLATED=1:
 *   the key comes from BA_SPEND_KEY_FILE (never from the environment); the guard refuses to start if it
 *   runs as root, if the key file or the ledger is not owned by its own user or is readable/writable by
 *   group/others, or if a key variable is present in its environment. Set up with
 *   scripts/assistant/guard-isolated/setup-linux.sh (docs/AI_PROVIDER_SETUP.md §5b).
 *
 *   BUSINESSAI_STAGING_ANTHROPIC_KEY=… BA_SPEND_CAP_USD=4.50 node scripts/assistant/spend-guard.mjs
 *   options (env): BA_SPEND_PORT (default 3599), BA_SPEND_LEDGER (default ~/.businessai/real-ai-spend.jsonl),
 *                  BA_SPEND_MAX_OUTPUT (default and maximum 8192), BA_SPEND_UPSTREAM (tests only: a loopback http double)
 * The cap may never be set above US$5 (the owner's limit for this phase). Status: GET /__guard/status.
 * Exit: 2 refused (missing key, cap above the limit, upstream not allowed).
 */
import http from 'node:http'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const OWNER_LIMIT_USD = 5
/** isolated mode: fixed paths and cap (a launcher cannot point the guard at a fresh ledger or raise the cap) */
export const ISOLATED = { keyFile: '/etc/ba-guard/anthropic.key', ledger: '/var/lib/ba-guard/real-ai-spend.jsonl', capUsd: 4.5 }
/** hard bounds of ONE request: they bound the damage of any counting error to a fraction of the margin (5 − 4.50) */
export const MAX_BODY_BYTES = 2_000_000
export const MAX_INPUT_TOKENS = 60_000
export const MAX_OUTPUT_TOKENS = 8_192

/** Only the request shape the BusinessAI adapter sends. Every field that can change the PRICE is refused:
 *  speed (fast mode, 2× price), inference_geo (data residency premium), service_tier, fallbacks (another model
 *  may answer, at its own price), container / mcp_servers (server-side execution), context_management, top-level
 *  cache_control (automatic caching could choose a 1-hour TTL), any cache_control with a TTL other than 5 minutes,
 *  and any anthropic-beta header (betas may enable priced features). */
const ALLOWED_KEYS = new Set(['model', 'max_tokens', 'system', 'messages', 'tools', 'tool_choice', 'thinking', 'output_config', 'stream', 'metadata', 'stop_sequences'])
const ALLOWED_OUTPUT_CONFIG = new Set(['effort', 'format'])
export function requestProblem(body, headers = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'body must be a JSON object'
  if (headers['anthropic-beta']) return 'anthropic-beta headers are not allowed'
  if (headers['anthropic-version'] && !['2023-06-01', '2026-10-21'].includes(headers['anthropic-version'])) return 'anthropic-version not allowed'
  const extra = Object.keys(body).filter((k) => !ALLOWED_KEYS.has(k))
  if (extra.length) return `fields not allowed: ${extra.join(', ')}`
  if (!PRICES[body.model]) return 'model not registered'
  if (body.output_config && Object.keys(body.output_config).some((k) => !ALLOWED_OUTPUT_CONFIG.has(k))) return 'output_config fields not allowed'
  if ((body.tools ?? []).some((t) => (t.type && t.type !== 'custom') || !t.input_schema)) return 'server tools are not allowed (custom tools with input_schema only)'
  let badTtl = false
  const walk = (x) => { if (badTtl || !x || typeof x !== 'object') return; if (x.cache_control && (x.cache_control.type !== 'ephemeral' || (x.cache_control.ttl ?? '5m') !== '5m')) { badTtl = true; return } for (const v of Object.values(x)) walk(v) }
  walk({ system: body.system, messages: body.messages, tools: body.tools })
  if (badTtl) return 'only 5-minute ephemeral cache_control is allowed'
  return null
}

/** A response priced differently from what was reserved: another model, fast mode, data residency, 1-hour cache,
 *  server tools or a fallback iteration. Such a response stops the guard (UNSAFE) and is charged its reservation. */
export function responseAnomaly(model, info) {
  const u = info.raw ?? {}
  if (info.model && info.model !== model) return `served by ${info.model} instead of ${model}`
  if (u.speed && u.speed !== 'standard') return `speed ${u.speed}`
  if (u.inference_geo && !['global', 'not_available'].includes(u.inference_geo)) return `inference_geo ${u.inference_geo}`
  if ((u.cache_creation?.ephemeral_1h_input_tokens ?? 0) > 0) return '1-hour cache write'
  if (u.server_tool_use && Object.values(u.server_tool_use).some((n) => Number(n) > 0)) return 'server tool use'
  if (Array.isArray(u.iterations) && u.iterations.some((x) => x?.type && x.type !== 'message')) return 'extra iterations (fallback / advisor)'
  return null
}

// Prices in nano-dollars per token, copied from src/lib/intelligence/registry.ts (tests/spend-guard.test.ts keeps them equal).
export const PRICES = {
  'claude-haiku-5-5': { input: 100, output: 500, cacheWrite5m: 125, cacheRead: 10, longContext: { aboveTokens: 100_000, input: 500, output: 2500, cacheWrite5m: 625, cacheRead: 50 } },
  'claude-sonnet-5-5': { input: 2000, output: 10000, cacheWrite5m: 2500, cacheRead: 100 },
  'claude-opus-5-5': { input: 4000, output: 20000, cacheWrite5m: 5000, cacheRead: 200 },
  'claude-fable-5-2': { input: 8000, output: 40000, cacheWrite5m: 10000, cacheRead: 200 },
}

/** worst case of one request, in nano-dollars */
export function reservationNanos(model, countedInput, maxTokens) {
  const p = PRICES[model]
  const inTokens = BigInt(Math.ceil(countedInput * 1.1) + 64)
  const inRate = BigInt(Math.max(p.input, p.cacheWrite5m, p.longContext?.input ?? 0, p.longContext?.cacheWrite5m ?? 0))
  const outRate = BigInt(Math.max(p.output, p.longContext?.output ?? 0))
  return inTokens * inRate + BigInt(maxTokens) * outRate
}

/** real cost from the usage the API reports, in nano-dollars */
export function costNanos(model, u) {
  const p0 = PRICES[model]
  const inputAll = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  const p = p0.longContext && inputAll > p0.longContext.aboveTokens ? p0.longContext : p0
  return BigInt(u.input_tokens ?? 0) * BigInt(p.input) + BigInt(u.output_tokens ?? 0) * BigInt(p.output)
    + BigInt(u.cache_creation_input_tokens ?? 0) * BigInt(p.cacheWrite5m) + BigInt(u.cache_read_input_tokens ?? 0) * BigInt(p.cacheRead)
}

export const usd = (n) => (Number(n) / 1e9).toFixed(6)

/** reads the cumulative spend of the ledger (every settled line counts) */
export function ledgerSpent(file) {
  if (!existsSync(file)) return 0n
  let total = 0n
  const open = new Map()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const e = JSON.parse(line)          // a corrupt ledger stops the guard (fail closed)
    if (e.kind === 'reserved') open.set(e.rid, BigInt(e.reserve_nanos))
    if (e.kind === 'settled') { total += BigInt(e.cost_nanos); open.delete(e.rid) }
  }
  for (const r of open.values()) total += r     // forwarded but never settled (crash): worst case
  return total
}

/** the first stop recorded in the ledger (UNSAFE response, Anthropic limit): a restart does NOT lift it —
 *  only the owner, with root, can review and remove it */
export function ledgerStop(file) {
  if (!existsSync(file)) return null
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    const e = JSON.parse(line)
    if (e.kind === 'stopped') return `${e.reason} (recorded ${e.at}; persists across restarts)`
  }
  return null
}

/** merges the usage fields of an SSE stream (message_start, message_delta) or a JSON body */
export function usageFrom(contentType, text) {
  const u = {}, raw = {}
  const take = (x) => { if (!x) return; Object.assign(raw, x); for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) if (typeof x[k] === 'number') u[k] = x[k] }
  let ok = false, id = null, model = null
  if (/event-stream/.test(contentType ?? '')) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue
      let ev; try { ev = JSON.parse(line.slice(5)) } catch { continue }
      if (ev.type === 'message_start') { take(ev.message?.usage); id = ev.message?.id ?? id; model = ev.message?.model ?? model }
      if (ev.type === 'message_delta') take(ev.usage)
      if (ev.type === 'message_stop') ok = true
    }
  } else {
    try { const b = JSON.parse(text); take(b.usage); id = b.id ?? null; model = b.model ?? null; ok = !!b.usage } catch { ok = false }
  }
  return { ok, usage: u, raw, id, model }
}

/** Isolated mode: the key file and the ledger belong to this process's user alone; never root, never a key in the environment. */
export function checkIsolation({ keyFile, ledger }) {
  const fail = (m) => { throw Object.assign(new Error(`isolation: ${m}`), { refused: true }) }
  const uid = process.getuid?.()
  if (uid === undefined) fail('unsupported platform')
  if (uid === 0) fail('the guard must not run as root (use its dedicated user)')
  if (process.env.BUSINESSAI_STAGING_ANTHROPIC_KEY || process.env.ANTHROPIC_API_KEY) fail('a key variable is present in the environment; the key must come only from BA_SPEND_KEY_FILE')
  if (!keyFile) fail('BA_SPEND_KEY_FILE is not set')
  if (!ledger) fail('BA_SPEND_LEDGER is not set')
  const own = (path, what) => {
    const st = lstatSync(path)          // lstat: a symbolic link is refused (it could redirect the key or the ledger)
    if (st.isSymbolicLink()) fail(`${what} is a symbolic link`)
    if (st.uid !== uid) fail(`${what} is not owned by the guard user`)
    if (st.mode & 0o077) fail(`${what} is accessible to group/others (must be 600/700)`)
  }
  own(keyFile, 'the key file')
  own(dirname(keyFile), 'the key directory')
  // the ledger must already exist (setup-linux.sh creates it, append-only): a missing ledger would mean a reset
  if (!existsSync(ledger)) fail('the ledger does not exist (a missing ledger would reset the spend); run setup-linux.sh')
  own(ledger, 'the ledger')
  own(dirname(ledger), 'the ledger directory')
}

export async function startGuard(opts = {}) {
  const isolated = opts.isolated ?? process.env.BA_SPEND_ISOLATED === '1'
  // isolated: the paths are FIXED (environment ignored; only the test suite passes them as options)
  const keyFile = isolated ? (opts.keyFile ?? ISOLATED.keyFile) : (opts.keyFile ?? process.env.BA_SPEND_KEY_FILE)
  if (isolated) checkIsolation({ keyFile, ledger: opts.ledger ?? ISOLATED.ledger })
  if (isolated && opts.ledger === undefined) opts = { ...opts, ledger: ISOLATED.ledger }
  const key = isolated ? readFileSync(keyFile, 'utf8').trim() : (opts.key ?? process.env.BUSINESSAI_STAGING_ANTHROPIC_KEY)
  const capUsd = Number(opts.capUsd ?? process.env.BA_SPEND_CAP_USD ?? 4.5)
  if (isolated && capUsd > ISOLATED.capUsd) throw Object.assign(new Error(`cap must be ≤ US$${ISOLATED.capUsd} in isolated mode`), { refused: true })
  // isolated: the destination of the key is fixed too (an environment variable cannot point it at another server)
  const upstream = opts.upstream ?? (isolated ? 'https://api.anthropic.com' : process.env.BA_SPEND_UPSTREAM ?? 'https://api.anthropic.com')
  const ledger = opts.ledger ?? process.env.BA_SPEND_LEDGER ?? join(homedir(), '.businessai', 'real-ai-spend.jsonl')
  const maxOutput = Math.min(Number(opts.maxOutput ?? process.env.BA_SPEND_MAX_OUTPUT ?? MAX_OUTPUT_TOKENS), MAX_OUTPUT_TOKENS)
  const port = Number(opts.port ?? process.env.BA_SPEND_PORT ?? 3599)
  if (!key) throw Object.assign(new Error('BUSINESSAI_STAGING_ANTHROPIC_KEY is not set'), { refused: true })
  if (!(capUsd > 0 && capUsd <= OWNER_LIMIT_USD)) throw Object.assign(new Error(`cap must be > 0 and ≤ US$${OWNER_LIMIT_USD}`), { refused: true })
  if (upstream !== 'https://api.anthropic.com' && !/^http:\/\/127\.0\.0\.1:\d+$/.test(upstream)) throw Object.assign(new Error('upstream must be https://api.anthropic.com (or a loopback test double)'), { refused: true })
  const cap = BigInt(Math.round(capUsd * 1e9))
  mkdirSync(dirname(ledger), { recursive: true })
  const state = { spent: ledgerSpent(ledger), open: 0n, requests: 0, refused: 0, stopped: ledgerStop(ledger) }
  const log = (e) => {      // durable: written and fsync'ed before the next step
    const fd = openSync(ledger, 'a', 0o600)
    try { writeSync(fd, JSON.stringify({ at: new Date().toISOString(), ...e }) + '\n'); fsyncSync(fd) } finally { closeSync(fd) }
  }
  let rid = 0
  let stopLogged = !!state.stopped
  const runId = `${process.pid}-${Date.now()}`
  let queue = Promise.resolve()
  const inspect = { seq: 0, entries: [] }

  const send = (res, status, type, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type, message } })) }
  const up = (path, headers, body) => fetch(upstream + path, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': headers['anthropic-version'] ?? '2023-06-01',
    'x-api-key': key }, body, redirect: 'error', signal: AbortSignal.timeout(10 * 60_000) })   // never follow a redirect (the key header would go with it)   // a hung upstream is cut (charged its reservation)

  async function handle(req, res, raw) {
    const path = (req.url ?? '').split('?')[0]
    if (req.method === 'GET' && path === '/__guard/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ upstream, real: upstream === 'https://api.anthropic.com', owner_limit_usd: OWNER_LIMIT_USD, cap_usd: usd(cap), spent_usd: usd(state.spent), remaining_usd: usd(cap - state.spent), requests: state.requests, refused: state.refused, stopped: state.stopped }))
    }
    if (req.method === 'GET' && path === '/__guard/inspect') {     // in memory only (never in the ledger); loopback only
      const since = Number(new URL(req.url, 'http://x').searchParams.get('since') ?? 0)
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ seq: inspect.seq, entries: inspect.entries.filter((e) => e.seq > since) }))
    }
    if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(path)) { state.refused++; return send(res, 403, 'guard_refused', 'only POST /v1/messages and /v1/messages/count_tokens') }
    if (state.stopped) { state.refused++; return send(res, 429, 'guard_stopped', state.stopped) }
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) { state.refused++; return send(res, 413, 'guard_refused', 'request too large') }
    let body
    try { body = JSON.parse(raw) } catch { state.refused++; return send(res, 400, 'guard_refused', 'invalid JSON') }
    const problem = requestProblem(body, req.headers)
    if (problem) { state.refused++; return send(res, 400, 'guard_refused', problem) }
    const fwdHeaders = req.headers
    if (path === '/v1/messages/count_tokens') {     // free endpoint: forwarded as is
      const r = await up(path, fwdHeaders, raw)
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }); return res.end(Buffer.from(await r.arrayBuffer()))
    }
    if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > maxOutput) { state.refused++; return send(res, 400, 'guard_refused', `max_tokens must be 1…${maxOutput}`) }
    // 1) exact input size (free)
    // only what determines the INPUT size (output-only options such as output_config / stream do not)
    const countBody = Object.fromEntries(['model', 'messages', 'system', 'tools', 'tool_choice', 'thinking'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]))
    const cr = await up('/v1/messages/count_tokens', fwdHeaders, JSON.stringify(countBody))
    if (!cr.ok) { const t = await cr.text(); res.writeHead(cr.status, { 'content-type': 'application/json' }); return res.end(t) }   // e.g. 401 / 400: nothing billed
    const counted = (await cr.json()).input_tokens
    if (!Number.isInteger(counted) || counted < 0) { state.refused++; return send(res, 502, 'guard_refused', 'token count unavailable') }
    if (counted > MAX_INPUT_TOKENS) { state.refused++; return send(res, 400, 'guard_refused', `input of ${counted} tokens above the limit ${MAX_INPUT_TOKENS}`) }
    // 2) reserve the worst case
    const reserve = reservationNanos(body.model, counted, body.max_tokens)
    if (state.spent + state.open + reserve > cap) {
      state.refused++; log({ kind: 'refused_budget', model: body.model, reserve_nanos: String(reserve), spent_nanos: String(state.spent) })
      return send(res, 429, 'budget_exceeded', `spend cap US$${usd(cap)} would be exceeded (spent US$${usd(state.spent)}, this request may cost up to US$${usd(reserve)})`)
    }
    const id = `${runId}-${++rid}`
    log({ kind: 'reserved', rid: id, model: body.model, reserve_nanos: String(reserve) })    // before forwarding
    state.open += reserve; state.requests++
    try {   // what the app sent: tool names offered and the tool results (the data the model saw) — for test assertions
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const first = msgs.find((m) => m.role === 'user')
      const question = typeof first?.content === 'string' ? first.content : (Array.isArray(first?.content) ? first.content.filter((b) => b.type === 'text').map((b) => b.text).join('') : '')
      const toolResults = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content))) : []))
      inspect.entries.push({ seq: ++inspect.seq, question, model: body.model, tools: (body.tools ?? []).map((t) => t.name), toolResults })
      if (inspect.entries.length > 500) inspect.entries.shift()
    } catch { /* inspection is best effort: it never blocks the request nor leaves a reservation open */ }
    let cost = reserve, info = { ok: false, usage: {}, id: null }
    try {
      const r = await up(path, fwdHeaders, raw)
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json', ...(r.headers.get('request-id') ? { 'request-id': r.headers.get('request-id') } : {}) })
      const chunks = []
      const reader = r.body.getReader()
      for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(Buffer.from(value)); res.write(value) }
      res.end()
      const text = Buffer.concat(chunks).toString('utf8')
      if (r.status >= 400) {      // API errors are not billed
        cost = 0n; info = { ok: true, usage: {}, id: r.headers.get('request-id') }
        // the independent limit of the Anthropic workspace / organization was reached: stop here too
        if (/usage limits|enforced_spend_limit_reached/.test(text)) state.stopped = 'Anthropic spend limit reached (second barrier); guard stopped'
      }
      else {
        info = usageFrom(r.headers.get('content-type'), text)
        const anomaly = info.ok ? responseAnomaly(body.model, info) : null
        if (anomaly) state.stopped = `UNSAFE: response priced differently from its reservation (${anomaly}); guard stopped`
        else if (info.ok) cost = costNanos(body.model, info.usage)
      }
    } catch {
      if (!res.headersSent) send(res, 502, 'guard_upstream', 'upstream failed'); else res.end()
    } finally {
      state.open -= reserve
      if (cost > reserve) state.stopped = `UNSAFE: a request cost US$${usd(cost)} above its reservation US$${usd(reserve)}; guard stopped`
      state.spent += cost
      log({ kind: 'settled', rid: id, model: body.model, request_id: info.id ?? null, usage_known: info.ok, usage: info.usage, reserve_nanos: String(reserve), cost_nanos: String(cost), spent_nanos: String(state.spent) })
      if (state.stopped && !stopLogged) { stopLogged = true; log({ kind: 'stopped', rid: id, reason: state.stopped }) }   // durable stop
      if (state.spent >= cap) state.stopped = state.stopped ?? `cap US$${usd(cap)} reached`
    }
  }

  const server = http.createServer((req, res) => {
    const parts = []
    let size = 0
    req.on('data', (c) => { size += c.length; if (size <= MAX_BODY_BYTES + 1) parts.push(c) })   // bounded memory: the excess is dropped
    req.on('end', () => {
      if (size > MAX_BODY_BYTES) { state.refused++; return send(res, 413, 'guard_refused', 'request too large') }
      queue = queue.then(() => handle(req, res, Buffer.concat(parts).toString('utf8')).catch(() => { if (!res.headersSent) send(res, 500, 'guard_error', 'guard error') }))
    })
  })
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, state, cap, ledger, close: () => new Promise((r) => server.close(r)) })))
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const g = await startGuard()
    console.log(JSON.stringify({ guard: g.url, cap_usd: usd(g.cap), spent_usd: usd(g.state.spent), ledger: g.ledger }))
  } catch (e) { console.error(`spend-guard: refused — ${e.message}`); process.exit(e.refused ? 2 : 1) }
}
