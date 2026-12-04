#!/usr/bin/env node
/**
 * READ-ONLY SQL against PRODUCTION over HTTPS, for when the PostgreSQL port is not reachable.
 * A drop-in for the `psql -tA` / `psql -A` calls of inspect.sh and migrate.sh (MODE=plan): same SQL files,
 * same text output, so their checks run unchanged.
 *
 *   node scripts/production/sql-https.mjs -tA -f supabase/inspect/inspect_migration_state.sql
 *   node scripts/production/sql-https.mjs -A  -c "select 1 as one"
 *
 * Endpoint: POST https://api.supabase.com/v1/projects/rugqcumiuqrjbfwpuslm/database/query/read-only
 *   (Supabase Management API, Beta; OAuth scope database:read, fine-grained permission database_read only;
 *   runs as a read-only database role). The general /database/query endpoint (database:write) is never used.
 * The project ref and the host are pinned here; there is no option to target another project.
 * Every query is also wrapped by this script as `select … from ( <file> ) q`, so only a single SELECT/WITH
 * query can run: a write statement is a syntax error before it reaches the database role.
 *
 * Auth: none is added here when SUPABASE_ACCESS_TOKEN is unset (a network proxy may inject it). When set, it is
 * sent as a Bearer token and never printed. Use a fine-grained token with ONLY "Database read" on this project.
 * Output: rows only, like psql; errors print the HTTP status and the API's error message, never the token.
 * Env: [SUPABASE_ACCESS_TOKEN], [SQL_HTTPS_BASE] (rehearsal only: must be http://127.0.0.1:<port>).
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PRODUCTION_REF = 'rugqcumiuqrjbfwpuslm'
const API = 'https://api.supabase.com'

/** @param {Record<string, string | undefined>} [env] */
export function endpoint(env = process.env) {
  const base = env.SQL_HTTPS_BASE ?? API
  if (base !== API && !/^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(base)) throw new Error('SQL_HTTPS_BASE may only be a local rehearsal server (http://127.0.0.1:<port>)')
  return `${base}/v1/projects/${PRODUCTION_REF}/database/query/read-only`
}

/** One query only: strip trailing comments / whitespace and the final semicolon; refuse anything after it. */
export function singleQuery(sql) {
  const lines = sql.replace(/\r/g, '').split('\n')
  while (lines.length && /^\s*(--.*)?$/.test(lines.at(-1))) lines.pop()
  // the final semicolon, and a comment after it on the same line (`… as x;   -- note`)
  const body = lines.join('\n').replace(/;[ \t]*(--[^\n']*)?\s*$/, '')
  if (!body.trim()) throw new Error('empty query')
  return body
}

/** Wraps the query so Postgres itself renders each row as text (record_out), plus the column names in order. */
export function wrap(sql) {
  return `select (select string_agg(k, '|' order by n) from json_object_keys(row_to_json(q)) with ordinality x(k, n)) as ba_h, q::text as ba_r from (\n${singleQuery(sql)}\n) q`
}

/** Parses Postgres record text "(a,,\"b,c\",t)" into fields; NULL and '' both become '' (as psql -A prints them). */
export function parseRecord(text) {
  if (typeof text !== 'string' || !text.startsWith('(') || !text.endsWith(')')) throw new Error('unexpected row format')
  const s = text.slice(1, -1), out = []
  let i = 0
  for (;;) {
    let v = ''
    if (s[i] === '"') {
      i++
      for (;;) {
        if (i >= s.length) throw new Error('unterminated quoted field')
        const c = s[i]
        if (c === '"' && s[i + 1] === '"') { v += '"'; i += 2 } else if (c === '"') { i++; break } else if (c === '\\') { v += s[i + 1]; i += 2 } else { v += c; i++ }
      }
    } else {
      while (i < s.length && s[i] !== ',') v += s[i++]
    }
    out.push(v)
    if (i >= s.length) break
    if (s[i] !== ',') throw new Error('unexpected character in row')
    i++
  }
  return out
}

/** Rows of the API response: an array of objects (or { result: [...] }), each with ba_h and ba_r. */
export function rowsOf(json) {
  const rows = Array.isArray(json) ? json : Array.isArray(json?.result) ? json.result : null
  if (!rows) throw new Error('unexpected response shape')
  return rows.map((r) => ({ h: r.ba_h, r: r.ba_r }))
}

export function render(rows, headed) {
  const lines = []
  if (headed && rows.length) lines.push(rows[0].h ?? '')
  for (const { r } of rows) lines.push(parseRecord(r).join('|'))
  return lines.join('\n')
}

export function parseArgs(argv) {
  let headed = null, sql = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-tA') headed = false
    else if (a === '-A') headed = true
    else if (a === '-f') sql = readFileSync(argv[++i], 'utf8')
    else if (a === '-c') sql = argv[++i]
    else throw new Error(`unsupported argument ${a}`)
  }
  if (headed === null || sql === null) throw new Error('usage: sql-https.mjs (-tA|-A) (-f FILE|-c SQL)')
  return { headed, sql }
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @param {(url: string, init: RequestInit) => Promise<Response>} [fetchImpl]
 */
export async function run(argv, env = process.env, fetchImpl = fetch) {
  const { headed, sql } = parseArgs(argv)
  const headers = { 'content-type': 'application/json' }
  if (env.SUPABASE_ACCESS_TOKEN) headers.authorization = `Bearer ${env.SUPABASE_ACCESS_TOKEN}`
  const res = await fetchImpl(endpoint(env), { method: 'POST', headers, body: JSON.stringify({ query: wrap(sql), disable_statement_timeout: false }), signal: AbortSignal.timeout(60_000) })
  const text = await res.text()
  if (!res.ok) {
    let msg = ''
    try { msg = String(JSON.parse(text)?.message ?? '') } catch { /* not JSON */ }
    throw new Error(`HTTP ${res.status}${msg ? `: ${msg.slice(0, 300)}` : ''}`)
  }
  return render(rowsOf(JSON.parse(text)), headed)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2)).then(
    (out) => { if (out) process.stdout.write(out + '\n') },
    (e) => { process.stderr.write(`sql-https: ${e.message}\n`); process.exit(1) },
  )
}
