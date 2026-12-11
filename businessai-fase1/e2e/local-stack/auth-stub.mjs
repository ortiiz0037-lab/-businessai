#!/usr/bin/env node
/**
 * LOCAL-ONLY stand-in for Supabase Auth (GoTrue), for the authenticated
 * browser test. It listens on 127.0.0.1, knows only the seeded test users,
 * signs HS256 JWTs with a secret generated for the run (shared with the
 * local PostgREST) and forwards /rest/v1/* to that local PostgREST.
 * It is not a real auth server and must never be exposed or deployed.
 *
 * Storage (/storage/v1/object/…): every operation is done AS THE USER on
 * storage.objects through the local PostgREST, so the real bucket policies
 * of the migrations (RLS) decide; the bytes are kept in STORAGE_DIR only
 * when the database accepted the row. Bucket size / type limits are read
 * from storage.buckets, like Supabase Storage does.
 *
 * MFA (/auth/v1/factors…): TOTP factors like Supabase Auth — enrol (secret shown once), challenge, verify (RFC 6238,
 * 30 s steps, ±1 step), unenrol (a verified factor needs an aal2 session). The factors live in auth.mfa_factors of
 * the local database (written with psql over PG_SOCKET), so the database's own MFA rule (draft 0052) sees them;
 * the user object lists them and a verified challenge returns an aal2 session.
 *
 * env: STUB_PORT, PGRST_URL (http://127.0.0.1:…), JWT_SECRET, TEST_PASSWORD, USERS (JSON {email: uuid}), STORAGE_DIR,
 *      PG_SOCKET / PG_PORT / PG_DB (MFA only)
 */
import http from 'node:http'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const PORT = Number(process.env.STUB_PORT)
const PGRST = process.env.PGRST_URL ?? ''
const SECRET = process.env.JWT_SECRET ?? ''
const PASSWORD = process.env.TEST_PASSWORD ?? ''
const USERS = JSON.parse(process.env.USERS ?? '{}')
const STORAGE_DIR = process.env.STORAGE_DIR ?? ''
if (!PORT || !/^http:\/\/127\.0\.0\.1:\d+$/.test(PGRST) || SECRET.length < 32 || PASSWORD.length < 12) {
  console.error('auth-stub: refusing to start (needs a local PostgREST, a 32+ char secret and a test password)'); process.exit(2)
}

const b64 = (b) => Buffer.from(b).toString('base64url')
export function sign(payload, secret = SECRET) {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const body = b64(JSON.stringify(payload))
  return `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`
}
function verify(token) {
  const [h, p, s] = String(token ?? '').split('.')
  if (!h || !p || !s) return null
  const good = createHmac('sha256', SECRET).update(`${h}.${p}`).digest()
  const got = Buffer.from(s, 'base64url')
  if (got.length !== good.length || !timingSafeEqual(got, good)) return null
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString())
  return claims.exp && claims.exp * 1000 > Date.now() ? claims : null
}
// ------------------------------------------------------------- MFA factors (auth.mfa_factors of the local database)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const sqlText = (v) => `'${String(v).replace(/'/g, "''")}'`
function psql(sql) {
  if (!process.env.PG_SOCKET || !process.env.PG_DB) return ''
  return execFileSync('psql', ['-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-h', process.env.PG_SOCKET, '-p', process.env.PG_PORT ?? '5432', '-U', 'postgres', '-d', process.env.PG_DB, '-c', sql],
    { encoding: 'utf8' }).trim()
}
function factorsOf(id) {
  if (!UUID_RE.test(id)) return []
  const out = psql(`select coalesce(json_agg(json_build_object('id', id, 'friendly_name', friendly_name, 'factor_type', factor_type, 'status', status, 'created_at', created_at, 'updated_at', updated_at) order by created_at), '[]') from auth.mfa_factors where user_id = '${id}'`)
  return out ? JSON.parse(out) : []
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const base32 = (buf) => { let bits = '', out = ''; for (const b of buf) bits += b.toString(2).padStart(8, '0'); for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)]; return out }
const unbase32 = (s) => { let bits = ''; for (const c of s) bits += B32.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out) }
export function totp(secret, at = Date.now(), step = 0) {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30) + step))
  const h = createHmac('sha1', unbase32(secret)).update(counter).digest()
  const o = h[h.length - 1] & 0xf
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000)).padStart(6, '0')
}
const challenges = new Map()   // challenge id → { factor, user, expires }

const userOf = (id, email) => ({ id, aud: 'authenticated', role: 'authenticated', email, email_confirmed_at: '2026-01-01T00:00:00Z',
  app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: {}, identities: [], factors: factorsOf(id), created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' })
function session(email, id, aal = 'aal1') {
  const now = Math.floor(Date.now() / 1000), exp = now + 3600
  const amr = aal === 'aal2' ? [{ method: 'totp', timestamp: now }, { method: 'password', timestamp: now }] : [{ method: 'password', timestamp: now }]
  const access = sign({ sub: id, email, role: 'authenticated', aud: 'authenticated', iat: now, exp, session_id: randomUUID(), aal, amr })
  return { access_token: access, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: sign({ sub: id, email, typ: 'refresh', aal, exp: now + 86400 }), user: userOf(id, email) }
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)) }
const readBody = (req) => new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c))) })
const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')

// ------------------------------------------------------------- storage emulation (RLS decides)
const serviceToken = () => sign({ role: 'service_role', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 })
const pg = (path, init = {}, token) => fetch(PGRST + path, { ...init, headers: { 'accept-profile': 'storage', 'content-profile': 'storage', 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) } })
const fileOf = (bucket, name) => {
  const f = resolve(STORAGE_DIR, bucket, name)
  if (!f.startsWith(resolve(STORAGE_DIR) + '/') || name.split('/').some((s) => s === '..' || s === '')) throw new Error('bad path')
  return f
}
const storageErr = (res, status, message) => send(res, status, { statusCode: String(status), error: status === 404 ? 'not_found' : status === 409 ? 'Duplicate' : 'Unauthorized', message })
async function canSee(token, bucket, name) {
  const r = await pg(`/objects?select=name&bucket_id=eq.${encodeURIComponent(bucket)}&name=eq.${encodeURIComponent(name)}`, {}, token)
  return r.ok && (await r.json()).length === 1
}
async function storage(req, res, url) {
  if (!STORAGE_DIR) return storageErr(res, 404, 'storage not enabled')
  const rest = decodeURIComponent(url.pathname.slice('/storage/v1/object/'.length))
  const token = bearer(req)
  const claims = verify(token)
  // public objects
  if (req.method === 'GET' && rest.startsWith('public/')) {
    const [bucket, ...p] = rest.slice(7).split('/'); const name = p.join('/')
    const b = await (await pg(`/buckets?select=public&id=eq.${encodeURIComponent(bucket)}`, {}, serviceToken())).json()
    const f = fileOf(bucket, name)
    if (!b[0]?.public || !existsSync(f)) return storageErr(res, 404, 'Object not found')
    res.writeHead(200, { 'content-type': readFileSync(f + '.type', 'utf8') }); return res.end(readFileSync(f))
  }
  // signed URLs: create (needs read access) and use (token)
  if (rest.startsWith('sign/')) {
    const [bucket, ...p] = rest.slice(5).split('/'); const name = p.join('/')
    if (req.method === 'POST') {
      if (!claims || !(await canSee(token, bucket, name))) return storageErr(res, 400, 'Object not found')
      const t = sign({ typ: 'storage', bucket, name, exp: Math.floor(Date.now() / 1000) + Math.min(3600, Number(JSON.parse((await readBody(req)).toString() || '{}').expiresIn) || 60) })
      return send(res, 200, { signedURL: `/object/sign/${bucket}/${name}?token=${t}` })
    }
    const c = verify(url.searchParams.get('token'))
    const f = fileOf(bucket, name)
    if (!c || c.typ !== 'storage' || c.bucket !== bucket || c.name !== name || !existsSync(f)) return storageErr(res, 400, 'Invalid signature')
    res.writeHead(200, { 'content-type': readFileSync(f + '.type', 'utf8') }); return res.end(readFileSync(f))
  }
  if (!claims) return storageErr(res, 400, 'Invalid JWT')
  const path = rest.startsWith('authenticated/') ? rest.slice(14) : rest
  const [bucket, ...p] = path.split('/'); const name = p.join('/')
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!(await canSee(token, bucket, name)) || !existsSync(fileOf(bucket, name))) return storageErr(res, 400, 'Object not found')
    const f = fileOf(bucket, name)
    res.writeHead(200, { 'content-type': readFileSync(f + '.type', 'utf8') }); return res.end(req.method === 'HEAD' ? undefined : readFileSync(f))
  }
  if (req.method === 'DELETE' && !name) {                     // remove({ prefixes })
    const { prefixes = [] } = JSON.parse((await readBody(req)).toString() || '{}')
    const out = []
    for (const n of prefixes) {
      const r = await pg(`/objects?bucket_id=eq.${encodeURIComponent(bucket)}&name=eq.${encodeURIComponent(n)}`, { method: 'DELETE', headers: { prefer: 'return=representation' } }, token)
      if (r.ok && (await r.json()).length) { const f = fileOf(bucket, n); rmSync(f, { force: true }); rmSync(f + '.type', { force: true }); out.push({ name: n, bucket_id: bucket }) }
    }
    return send(res, 200, out)
  }
  if (req.method === 'POST' || req.method === 'PUT') {        // upload
    const raw = await readBody(req)
    let bytes = raw, type = req.headers['content-type'] ?? 'application/octet-stream'
    if (/^multipart\/form-data/.test(type)) {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': type }, body: raw }).formData()
      const file = form.get('')
      if (!(file instanceof Blob)) return storageErr(res, 400, 'No file')
      bytes = Buffer.from(await file.arrayBuffer()); type = file.type || 'application/octet-stream'
    }
    const b = (await (await pg(`/buckets?select=file_size_limit,allowed_mime_types&id=eq.${encodeURIComponent(bucket)}`, {}, serviceToken())).json())[0]
    if (!b) return storageErr(res, 404, 'Bucket not found')
    if (b.file_size_limit && bytes.length > b.file_size_limit) return send(res, 413, { statusCode: '413', error: 'Payload too large', message: 'The object exceeded the maximum allowed size' })
    if (b.allowed_mime_types?.length && !b.allowed_mime_types.includes(type.split(';')[0])) return send(res, 415, { statusCode: '415', error: 'invalid_mime_type', message: `mime type ${type} is not supported` })
    const r = await pg('/objects', { method: 'POST', headers: { prefer: 'return=representation' }, body: JSON.stringify({ bucket_id: bucket, name, owner: claims.sub }) }, token)
    if (!r.ok) { const e = await r.json().catch(() => ({})); return storageErr(res, r.status === 409 ? 409 : 403, e.message ?? 'new row violates row-level security policy') }
    const row = (await r.json())[0]
    const f = fileOf(bucket, name); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, bytes); writeFileSync(f + '.type', type.split(';')[0])
    return send(res, 200, { Id: row.id, Key: `${bucket}/${name}` })
  }
  return storageErr(res, 400, 'unsupported')
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  // the browser calls Storage directly (logo / signature upload), like with Supabase: CORS for local origins only
  const origin = req.headers.origin
  if (origin && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) {
    res.setHeader('access-control-allow-origin', origin); res.setHeader('access-control-allow-credentials', 'true')
    res.setHeader('access-control-allow-headers', 'authorization, apikey, content-type, x-client-info, x-upsert, cache-control, accept-profile, content-profile, prefer, range, x-supabase-api-version')
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS')
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  try {
    if (url.pathname === '/auth/v1/token' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}')
      if (url.searchParams.get('grant_type') === 'password') {
        const id = USERS[String(body.email ?? '').toLowerCase()]
        if (!id || body.password !== PASSWORD) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials', code: 'invalid_credentials', msg: 'Invalid login credentials' })
        return send(res, 200, session(body.email.toLowerCase(), id))
      }
      if (url.searchParams.get('grant_type') === 'refresh_token') {
        const c = verify(body.refresh_token)
        if (!c || c.typ !== 'refresh') return send(res, 400, { error: 'invalid_grant', code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' })
        return send(res, 200, session(c.email, c.sub, c.aal === 'aal2' ? 'aal2' : 'aal1'))
      }
      return send(res, 400, { error: 'unsupported_grant_type' })
    }
    if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
      const c = verify(bearer(req))
      if (!c || c.role !== 'authenticated') return send(res, 401, { code: 'bad_jwt', msg: 'invalid JWT' })
      return send(res, 200, userOf(c.sub, c.email))
    }
    if (url.pathname === '/auth/v1/logout') return send(res, 204)
    // admin API (service role only), as Supabase Auth: list users, list / delete a user's MFA factors
    if (url.pathname.startsWith('/auth/v1/admin/')) {
      const c = verify(bearer(req))
      if (!c || c.role !== 'service_role') return send(res, 401, { code: 'not_admin', msg: 'User not allowed' })
      const parts = url.pathname.split('/')   // ['', 'auth', 'v1', 'admin', 'users', id?, 'factors'?, factorId?]
      if (parts[4] !== 'users') return send(res, 404, { msg: 'not found (local auth stub)' })
      if (parts.length === 5 && req.method === 'GET') {
        const all = Object.entries(USERS).map(([email, id]) => userOf(id, email))
        const per = Math.min(Number(url.searchParams.get('per_page') ?? 50) || 50, 1000), page = Math.max(Number(url.searchParams.get('page') ?? 1) || 1, 1)
        res.setHeader('x-total-count', String(all.length))
        return send(res, 200, { aud: 'authenticated', users: all.slice((page - 1) * per, page * per) })
      }
      const uid = parts[5] ?? ''
      if (!UUID_RE.test(uid) || parts[6] !== 'factors') return send(res, 404, { code: 'user_not_found', msg: 'User not found' })
      if (!Object.values(USERS).includes(uid)) return send(res, 404, { code: 'user_not_found', msg: 'User not found' })
      if (parts.length === 7 && req.method === 'GET') return send(res, 200, factorsOf(uid))
      const fid = parts[7] ?? ''
      if (parts.length === 8 && req.method === 'DELETE' && UUID_RE.test(fid)) {
        const n = psql(`with d as (delete from auth.mfa_factors where id = '${fid}' and user_id = '${uid}' returning 1) select count(*) from d`)
        return n === '1' ? send(res, 200, { id: fid }) : send(res, 404, { code: 'mfa_factor_not_found', msg: 'Factor not found' })
      }
      return send(res, 405, { code: 'method_not_allowed', msg: 'not supported by the local stub' })
    }
    if (url.pathname === '/auth/v1/factors' || url.pathname.startsWith('/auth/v1/factors/')) {
      const c = verify(bearer(req))
      if (!c || c.role !== 'authenticated' || !UUID_RE.test(c.sub)) return send(res, 401, { code: 'bad_jwt', msg: 'invalid JWT' })
      const body = req.method === 'POST' ? JSON.parse((await readBody(req)).toString() || '{}') : {}
      const [, , , , factorId, op] = url.pathname.split('/')
      if (url.pathname === '/auth/v1/factors' && req.method === 'POST') {
        if (body.factor_type !== 'totp') return send(res, 422, { code: 'mfa_factor_type_unsupported', msg: 'only totp' })
        const name = String(body.friendly_name ?? '').slice(0, 80)
        if (factorsOf(c.sub).some((f) => f.friendly_name === name)) return send(res, 422, { code: 'mfa_factor_name_conflict', msg: 'A factor with that name already exists' })
        const secret = base32(randomBytes(20)), id = randomUUID()
        psql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, secret) values ('${id}', '${c.sub}', ${sqlText(name)}, 'totp', 'unverified', '${secret}')`)
        const uri = `otpauth://totp/${encodeURIComponent(body.issuer ?? 'BusinessAI')}:${encodeURIComponent(c.email)}?secret=${secret}&issuer=${encodeURIComponent(body.issuer ?? 'BusinessAI')}`
        const qr = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><rect width="160" height="160" fill="#fff"/><text x="8" y="84" font-size="10">QR (local)</text></svg>`
        return send(res, 200, { id, type: 'totp', friendly_name: name, totp: { qr_code: qr, secret, uri } })
      }
      if (!UUID_RE.test(factorId ?? '')) return send(res, 404, { code: 'mfa_factor_not_found', msg: 'Factor not found' })
      const row = psql(`select status || '|' || secret from auth.mfa_factors where id = '${factorId}' and user_id = '${c.sub}'`)
      if (!row) return send(res, 404, { code: 'mfa_factor_not_found', msg: 'Factor not found' })
      const [status, secret] = row.split('|')
      if (req.method === 'DELETE' && !op) {
        if (status === 'verified' && c.aal !== 'aal2') return send(res, 403, { code: 'insufficient_aal', msg: 'AAL2 required to unenroll verified factor' })
        psql(`delete from auth.mfa_factors where id = '${factorId}'`)
        return send(res, 200, { id: factorId })
      }
      if (req.method === 'POST' && op === 'challenge') {
        const id = randomUUID(), expires = Math.floor(Date.now() / 1000) + 300
        challenges.set(id, { factor: factorId, user: c.sub, expires })
        return send(res, 200, { id, type: 'totp', expires_at: expires })
      }
      if (req.method === 'POST' && op === 'verify') {
        const ch = challenges.get(String(body.challenge_id ?? ''))
        if (!ch || ch.factor !== factorId || ch.user !== c.sub || ch.expires < Date.now() / 1000) return send(res, 422, { code: 'mfa_challenge_expired', msg: 'Challenge not found or expired' })
        const code = String(body.code ?? '')
        if (![-1, 0, 1].some((st) => totp(secret, Date.now(), st) === code)) return send(res, 422, { code: 'mfa_verification_failed', msg: 'Invalid TOTP code entered' })
        challenges.delete(String(body.challenge_id))
        if (status !== 'verified') psql(`update auth.mfa_factors set status = 'verified', updated_at = now() where id = '${factorId}'`)
        return send(res, 200, session(c.email, c.sub, 'aal2'))
      }
      return send(res, 405, { code: 'method_not_allowed', msg: 'not supported by the local stub' })
    }
    if (url.pathname.startsWith('/storage/v1/object/')) return await storage(req, res, url)
    if (url.pathname.startsWith('/rest/v1/')) {
      const target = PGRST + url.pathname.slice('/rest/v1'.length) + url.search
      const headers = {}
      for (const k of ['authorization', 'accept', 'content-type', 'prefer', 'range', 'range-unit', 'accept-profile', 'content-profile']) if (req.headers[k]) headers[k] = req.headers[k]
      // like Supabase: a request without a valid user token is anonymous (the publishable key is not a JWT here)
      const tok = bearer(req)
      if (!tok || (!verify(tok) && !/^ey/.test(tok))) headers.authorization = `Bearer ${sign({ role: 'anon', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })}`
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req)
      const r = await fetch(target, { method: req.method, headers, body })
      const out = {}
      for (const k of ['content-type', 'content-range', 'preference-applied', 'location']) { const v = r.headers.get(k); if (v) out[k] = v }
      res.writeHead(r.status, out)
      return res.end(Buffer.from(await r.arrayBuffer()))
    }
    console.error(`auth-stub: unhandled ${req.method} ${url.pathname}`)
    return send(res, 404, { msg: 'not found (local auth stub)' })
  } catch (e) {
    console.error('auth-stub error', e)
    return send(res, 500, { msg: 'stub error' })
  }
}).listen(PORT, '127.0.0.1', () => console.log(`auth-stub ready on 127.0.0.1:${PORT}`))
