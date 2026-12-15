/**
 * TEST DOUBLE of the Square API — LOCAL TESTS ONLY. It is NOT Square and never pretends to be in the product:
 * the app reaches it only when SQUARE_BASE_URL is a loopback http URL outside production (config.ts), and the
 * connection is stored and shown as environment 'test_double'. No merchant, card or money is involved; every
 * order, refund and payout below is a fixture. Built from Square's documented request / response shapes:
 *
 *   OAuth     GET  /oauth2/authorize (consent simulated, redirects back with code + state, or error=access_denied)
 *             POST /oauth2/token (authorization_code | refresh_token)   POST /oauth2/token/status   POST /oauth2/revoke
 *   API       GET  /v2/locations   GET /v2/orders/{id}   POST /v2/orders/search   GET /v2/refunds/{id}   GET /v2/payments/{id}
 *             GET  /v2/catalog/list?types=ITEM   GET /v2/payouts   GET /v2/payouts/{id}/payout-entries
 *   Webhooks  signed like Square: x-square-hmacsha256-signature = base64(HMAC-SHA256(key, notification URL + body))
 *
 * Control endpoints for the tests, under /_double/: consent mode, upsert orders / refunds / payouts, deliver a
 * signed webhook, expire access tokens, reject refresh tokens, make calls fail, make revocation fail, state.
 * Small page sizes on purpose (catalog 2, payouts 1, entries 2, search 3) so pagination is always exercised.
 */
import { createHmac, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

export const MERCHANT = 'MLR-DBL-1'
export const READ_SCOPES = ['MERCHANT_PROFILE_READ', 'ORDERS_READ', 'ITEMS_READ', 'PAYMENTS_READ', 'PAYOUTS_READ']

export function startSquareDouble({ port, appId, secret, webhookKey, webhookUrl, redirectUri }) {
  const log = []
  const codes = new Map()        // code → { merchant, scopes }
  const access = new Map()       // access token → { merchant, scopes, expiresAt, revoked }
  const refresh = new Map()      // refresh token → { merchant, scopes, revoked }
  let consent = { mode: 'approve', merchant: MERCHANT }
  let failRevoke = false
  const failures = []            // { prefix, status, times }
  const merchants = new Map()
  const m = (id) => {
    if (!merchants.has(id)) merchants.set(id, { locations: [{ id: 'LOC-SJ', name: 'San Juan (DOBLE)', status: 'ACTIVE' }, { id: 'LOC-PO', name: 'Ponce (DOBLE)', status: 'ACTIVE' }],
      catalog: [
        { type: 'ITEM', id: 'IT-CAF', item_data: { name: 'Café molido', variations: [{ type: 'ITEM_VARIATION', id: 'V-CAF-REG', item_variation_data: { name: 'Regular', sku: 'CAF-1', price_money: { amount: 1000, currency: 'USD' } } }] } },
        { type: 'ITEM', id: 'IT-TE', item_data: { name: 'Té', variations: [{ type: 'ITEM_VARIATION', id: 'V-TE-CAJA', item_variation_data: { name: 'Caja', upc: '4006381333931', price_money: { amount: 500, currency: 'USD' } } }] } },
        { type: 'ITEM', id: 'IT-GAL', item_data: { name: 'Galletas', variations: [{ type: 'ITEM_VARIATION', id: 'V-GAL', item_variation_data: { name: 'Paquete', price_money: { amount: 300, currency: 'USD' } } }] } },
        { type: 'ITEM', id: 'IT-OLD', is_deleted: true, item_data: { name: 'Descontinuado', variations: [] } },
      ],
      orders: new Map(), refunds: new Map(), payments: new Map(), payouts: [] })
    return merchants.get(id)
  }
  m(MERCHANT)
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)) }
  const sqError = (res, status, code, category = 'INVALID_REQUEST_ERROR') => send(res, status, { errors: [{ category, code, detail: 'test double' }] })
  const read = (req) => new Promise((ok) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => ok(Buffer.concat(c).toString('utf8'))) })
  const now = () => new Date().toISOString()
  const page = (list, cursor, size) => { const start = cursor ? Number(cursor) : 0; const next = start + size < list.length ? String(start + size) : undefined; return { items: list.slice(start, start + size), cursor: next } }
  const issue = (merchant, scopes) => {
    const a = `EAAAdbl${randomBytes(12).toString('hex')}`, r = `EQAAdbl${randomBytes(12).toString('hex')}`
    access.set(a, { merchant, scopes, expiresAt: Date.now() + 30 * 86400_000, revoked: false })
    refresh.set(r, { merchant, scopes, revoked: false })
    return { a, r }
  }
  const bearer = (req) => { const t = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]; const x = t ? access.get(t) : null; return x && !x.revoked && x.expiresAt > Date.now() ? x : null }

  async function deliver(type, object, eventId) {
    const body = JSON.stringify({ merchant_id: object.merchant ?? MERCHANT, type, event_id: eventId ?? `dbl-ev-${randomBytes(6).toString('hex')}`, created_at: now(),
      data: { type: object.type, id: object.id, object: object.payload } })
    const sig = createHmac('sha256', webhookKey).update(webhookUrl + body).digest('base64')
    const r = await fetch(webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-square-hmacsha256-signature': sig }, body })
    return { status: r.status, body: await r.json().catch(() => null), event_id: JSON.parse(body).event_id }
  }

  const server = createServer(async (req, res) => {
    const raw = await read(req)
    let body = {}
    try { body = raw ? JSON.parse(raw) : {} } catch { return sqError(res, 400, 'INVALID_BODY') }
    const u = new URL(req.url, 'http://x'), path = u.pathname
    log.push({ method: req.method, path, at: Date.now(), grant: body.grant_type })
    // ------------------------------------------------------------ control (tests only)
    if (path.startsWith('/_double/')) {
      const mm = m(body.merchant ?? MERCHANT)
      switch (path) {
        case '/_double/consent': consent = { mode: body.mode ?? 'approve', merchant: body.merchant ?? MERCHANT }; return send(res, 200, { ok: true })
        case '/_double/order': {
          const prev = mm.orders.get(body.order.id)
          const o = { version: (prev?.version ?? 0) + 1, created_at: prev?.created_at ?? now(), ...body.order, updated_at: now() }
          mm.orders.set(o.id, o)
          for (const t of o.tenders ?? []) if (t.payment_id) mm.payments.set(t.payment_id, { id: t.payment_id, order_id: o.id, amount_money: t.amount_money, status: 'COMPLETED' })
          return send(res, 200, { order: o })
        }
        case '/_double/refund': { const r = { created_at: now(), ...body.refund, updated_at: now() }; mm.refunds.set(r.id, r); return send(res, 200, { refund: r }) }
        case '/_double/payout': { mm.payouts.push({ ...body.payout, entries: body.entries ?? [], created_at: body.payout.created_at ?? now() }); return send(res, 200, { ok: true }) }
        case '/_double/webhook': return send(res, 200, await deliver(body.type, body.object, body.event_id))
        case '/_double/expire_access': for (const t of access.values()) t.expiresAt = Date.now() - 1000; return send(res, 200, { ok: true })
        case '/_double/reject_refresh': for (const t of refresh.values()) t.revoked = true; return send(res, 200, { ok: true })
        case '/_double/fail': failures.push({ prefix: body.prefix, status: body.status ?? 500, times: body.times ?? 1 }); return send(res, 200, { ok: true })
        case '/_double/fail_revoke': failRevoke = !!body.on; return send(res, 200, { ok: true })
        case '/_double/state': return send(res, 200, { log, access: [...access.values()], refresh: [...refresh.values()], codes: codes.size })
        default: return send(res, 404, { error: 'unknown control' })
      }
    }
    const fail = failures.find((f) => f.times > 0 && path.startsWith(f.prefix))
    if (fail) { fail.times--; return sqError(res, fail.status, 'INTERNAL_SERVER_ERROR', 'API_ERROR') }
    // ------------------------------------------------------------ OAuth
    if (path === '/oauth2/authorize' && req.method === 'GET') {
      if (u.searchParams.get('client_id') !== appId) return send(res, 400, { error: 'invalid_client' })
      const back = new URL(redirectUri)
      back.searchParams.set('state', u.searchParams.get('state') ?? '')
      if (consent.mode === 'deny') back.searchParams.set('error', 'access_denied')
      else {
        let scopes = (u.searchParams.get('scope') ?? '').split(/[ +]/).filter(Boolean)
        if (consent.mode === 'scopes_missing') scopes = scopes.filter((s) => s !== 'PAYOUTS_READ')
        if (consent.mode === 'scopes_excess') scopes = [...scopes, 'PAYMENTS_WRITE']
        const code = `sq0cgb-dbl-${randomBytes(10).toString('hex')}`
        codes.set(code, { merchant: consent.merchant, scopes })
        back.searchParams.set('code', code); back.searchParams.set('response_type', 'code')
      }
      res.writeHead(302, { location: back.toString() }); return res.end()
    }
    if (path === '/oauth2/token' && req.method === 'POST') {
      if (body.client_id !== appId || body.client_secret !== secret) return send(res, 401, { error: 'invalid_client', message: 'test double' })
      if (body.grant_type === 'authorization_code') {
        const c = codes.get(body.code); codes.delete(body.code)
        if (!c) return send(res, 400, { error: 'invalid_grant' })
        const { a, r } = issue(c.merchant, c.scopes)
        return send(res, 200, { access_token: a, token_type: 'bearer', expires_at: new Date(access.get(a).expiresAt).toISOString(), merchant_id: c.merchant, refresh_token: r })
      }
      if (body.grant_type === 'refresh_token') {
        const r = refresh.get(body.refresh_token)
        if (!r || r.revoked) return send(res, 400, { error: 'invalid_grant' })
        const a = `EAAAdbl${randomBytes(12).toString('hex')}`
        access.set(a, { merchant: r.merchant, scopes: r.scopes, expiresAt: Date.now() + 30 * 86400_000, revoked: false })
        return send(res, 200, { access_token: a, token_type: 'bearer', expires_at: new Date(access.get(a).expiresAt).toISOString(), merchant_id: r.merchant, refresh_token: body.refresh_token })
      }
      return send(res, 400, { error: 'unsupported_grant_type' })
    }
    if (path === '/oauth2/token/status' && req.method === 'POST') {
      const t = bearer(req)
      if (!t) return sqError(res, 401, 'UNAUTHORIZED', 'AUTHENTICATION_ERROR')
      return send(res, 200, { scopes: t.scopes, expires_at: new Date(t.expiresAt).toISOString(), client_id: appId, merchant_id: t.merchant })
    }
    if (path === '/oauth2/revoke' && req.method === 'POST') {
      if (req.headers.authorization !== `Client ${secret}` || body.client_id !== appId) return sqError(res, 401, 'UNAUTHORIZED', 'AUTHENTICATION_ERROR')
      if (failRevoke) return sqError(res, 503, 'SERVICE_UNAVAILABLE', 'API_ERROR')
      const t = access.get(body.access_token)
      if (!t) return sqError(res, 404, 'NOT_FOUND')
      // Square revokes every token of this app for the merchant (access and refresh)
      for (const x of access.values()) if (x.merchant === t.merchant) x.revoked = true
      for (const x of refresh.values()) if (x.merchant === t.merchant) x.revoked = true
      return send(res, 200, { success: true })
    }
    // ------------------------------------------------------------ API (Bearer access token of a merchant)
    const t = bearer(req)
    if (!t) return sqError(res, 401, 'UNAUTHORIZED', 'AUTHENTICATION_ERROR')
    if (req.headers['square-version'] !== '2025-01-23') return sqError(res, 400, 'INVALID_SQUARE_VERSION_FORMAT')
    const mm = m(t.merchant)
    let x
    if (path === '/v2/locations') return send(res, 200, { locations: mm.locations })
    if ((x = /^\/v2\/orders\/([^/]+)$/.exec(path)) && req.method === 'GET') { const o = mm.orders.get(decodeURIComponent(x[1])); return o ? send(res, 200, { order: o }) : sqError(res, 404, 'NOT_FOUND') }
    if (path === '/v2/orders/search' && req.method === 'POST') {
      const since = Date.parse(body.query?.filter?.date_time_filter?.updated_at?.start_at ?? '1970-01-01T00:00:00Z')
      const states = body.query?.filter?.state_filter?.states ?? ['COMPLETED', 'CANCELED', 'OPEN']
      const list = [...mm.orders.values()].filter((o) => (body.location_ids ?? []).includes(o.location_id) && states.includes(o.state) && Date.parse(o.updated_at) >= since)
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at))
      const p = page(list, body.cursor, 3)
      return send(res, 200, { orders: p.items, ...(p.cursor ? { cursor: p.cursor } : {}) })
    }
    if ((x = /^\/v2\/refunds\/([^/]+)$/.exec(path))) { const r = mm.refunds.get(decodeURIComponent(x[1])); return r ? send(res, 200, { refund: r }) : sqError(res, 404, 'NOT_FOUND') }
    if ((x = /^\/v2\/payments\/([^/]+)$/.exec(path))) { const p = mm.payments.get(decodeURIComponent(x[1])); return p ? send(res, 200, { payment: p }) : sqError(res, 404, 'NOT_FOUND') }
    if (path === '/v2/catalog/list') {
      const p = page(mm.catalog.filter((o) => (u.searchParams.get('types') ?? 'ITEM').split(',').includes(o.type)), u.searchParams.get('cursor'), 2)
      return send(res, 200, { objects: p.items, ...(p.cursor ? { cursor: p.cursor } : {}) })
    }
    if (path === '/v2/payouts') {
      const begin = Date.parse(u.searchParams.get('begin_time') ?? '1970-01-01T00:00:00Z')
      const list = mm.payouts.filter((p) => p.location_id === u.searchParams.get('location_id') && Date.parse(p.created_at) >= begin)
      const p = page(list, u.searchParams.get('cursor'), 1)
      return send(res, 200, { payouts: p.items.map((x) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'entries'))), ...(p.cursor ? { cursor: p.cursor } : {}) })
    }
    if ((x = /^\/v2\/payouts\/([^/]+)\/payout-entries$/.exec(path))) {
      const po = mm.payouts.find((p) => p.id === decodeURIComponent(x[1]))
      if (!po) return sqError(res, 404, 'NOT_FOUND')
      const p = page(po.entries, u.searchParams.get('cursor'), 2)
      return send(res, 200, { payout_entries: p.items, ...(p.cursor ? { cursor: p.cursor } : {}) })
    }
    return sqError(res, 404, 'NOT_FOUND')
  })
  return new Promise((ok) => server.listen(port, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${port}`, log, close: () => new Promise((r) => server.close(r)) })))
}
